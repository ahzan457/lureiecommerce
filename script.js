/* ==========================================================================
   LUREÍ — Fine Jewellery & Accessories | Dubai, UAE
   Direct e-commerce: catalogue rendering + cart drawer + secure checkout
   --------------------------------------------------------------------------
   Architecture:
     Google Sheets        ->  Google Apps Script Web App (doGet, returns JSON)
     script.js            ->  fetch(APPS_SCRIPT_URL)  ->  render product cards

   Catalogue behaviour:
     • The catalogue renders from the local catalogue store, then reconciles
       with the live Google Sheets response; live load failures surface a
       persistent error banner with Retry and never fall back to mock data.
     • Both "Top Sellers" and "Collections" sections render the same catalogue.
     • Add to Cart updates the navbar badge and opens the slide-out cart drawer.
     • Proceed to Checkout opens a payment & delivery modal (card / COD).
   ========================================================================== */

(() => {
  "use strict";

  /* ------------------------------------------------------------------ *
   * 1. Configuration
   * ------------------------------------------------------------------ */

  /* Deployed Google Apps Script Web App (Deploy > New deployment > Web app,
     Execute as: Me, Who has access: Anyone).
     Keep the trailing /exec - the /dev URL only works while you are editing. */
  const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbyDQJa5eiimTNEDoDsuSpLvwDVJzLorWDyYoee9yvPi8qOJ2GVm89rA3OShjFCfY5S4/exec";

  /* Admin credentials are never bundled in client code. The operator signs in
     through the Apps Script "signIn" action, which returns a short-lived
     server-signed token; it is kept only for this tab in sessionStorage. */
  const ADMIN_TOKEN_STORAGE_KEY = "lurei_admin_token";

  const readAdminToken = () => {
    try {
      return String(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) || "").trim();
    } catch {
      return "";
    }
  };

  const writeAdminToken = (token) => {
    const value = String(token || "").trim();
    try {
      if (value) sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, value);
      else sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    } catch {}
    return !!value;
  };

  const CONFIG = {
    APPS_SCRIPT_URL,
    /* Same-origin Vercel serverless relay (api/gas.js). Used only when the
       direct cross-origin Apps Script request is blocked by the browser. */
    APPS_SCRIPT_PROXY_PATH: "/api/gas",
    REQUEST_TIMEOUT_MS: 12000,
    /* Catalogue mutations run in the background; keep each relay attempt
       short so a slow Apps Script cold start never stalls UI feedback. */
    GAS_SYNC_TIMEOUT_MS: 12000,
    PAGE_SIZE: 4,
    CURRENCY_RATE: 26.08, // 1 AED = 26.08 INR
    CONTACT_EMAIL: "lureiaccessories@gmail.com",
    CONTACT_WHATSAPP: "971525303886",
    CONTACT_PHONE_DISPLAY: "+971 52 530 3886",
    SMS_WEBHOOK_URL: "https://api.brevo.com/v3/sms", // SMS alert API — sends to +971525303886 on inquiries/orders
  };

  const makeCodedError = (message, code, cause) => {
    const error = new Error(message);
    error.code = code;
    if (cause !== undefined) error.cause = cause;
    return error;
  };

  /* Every external request goes through this wrapper so a hung or blocked
     connection fails with a clear, coded error instead of an indefinite
     spinner or a raw browser "Failed to fetch" TypeError. */
  const fetchWithTimeout = async (url, options, timeoutMs, label) => {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : CONFIG.REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      return await fetch(
        url,
        Object.assign({ redirect: "follow" }, options || {}, { signal: controller.signal })
      );
    } catch (error) {
      if (error && error.name === "AbortError") {
        throw makeCodedError(
          (label || "The request") + " timed out after " + Math.max(1, Math.round(limit / 1000)) + "s.",
          "TIMEOUT",
          error
        );
      }
      throw makeCodedError(
        (label || "The service") +
          " could not be reached. Check your internet connection and try again.",
        "NETWORK",
        error
      );
    } finally {
      clearTimeout(timer);
    }
  };

  /* Redact secrets from diagnostic URLs before they reach the console. */
  const redactDiagnosticUrl = (value) => {
    const raw = String(value || "");
    if (!raw) return "";
    try {
      const url = new URL(raw, window.location.href);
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
  };

  /* Structured transport diagnostics: action, transport, HTTP status, final
     URL (redacted), response type/content type and duration. Never logs
     request bodies, credentials or admin tokens. */
  const logGasDiagnostic = (level, details) => {
    try {
      const line = {
        action: details.action || "",
        transport: details.transport || "",
        method: details.method || "",
        status: details.status === undefined ? null : details.status,
        finalUrl: redactDiagnosticUrl(details.finalUrl || ""),
        responseType: details.responseType || "",
        contentType: details.contentType || "",
        durationMs: details.durationMs === undefined ? null : details.durationMs,
      };
      if (details.error) line.error = String(details.error);
      const logger =
        level === "error" ? console.error : level === "warn" ? console.warn : console.info;
      logger("[Lurei GAS]", line);
    } catch {}
  };

  /* Converts any fetch/Apps Script failure into an operator-readable message
     that distinguishes network/CORS/redirect/deployment failures from bad
     admin credentials. Never leaks raw "Failed to fetch". */
  const normalizeErrorMessage = (error, fallback) => {
    const raw = String((error && error.message) || error || "").trim();
    const code = (error && error.code) || "";
    if (/invalid admin credentials|invalid admin email or password|invalid credentials|unauthorized/i.test(raw)) {
      return "Invalid Admin Email or Password.";
    }
    if (code === "TIMEOUT" || /timed out|timeout|aborted/i.test(raw)) {
      return raw || "The request timed out. Please try again.";
    }
    if (
      code === "NETWORK" ||
      /failed to fetch|networkerror|load failed|network request failed/i.test(raw)
    ) {
      return /failed to fetch|networkerror|load failed|network request failed/i.test(raw)
        ? "Could not reach the service. Check your internet connection and try again."
        : raw || "Could not reach the service. Check your internet connection and try again.";
    }
    if (code === "HTTP_404" || /HTTP 404|deployment.*not found|does not exist/i.test(raw)) {
      return "Admin service unavailable (HTTP 404): the Apps Script deployment was not found. Redeploy the Web App and update APPS_SCRIPT_URL.";
    }
    if (code === "HTML") {
      return "The service returned an unexpected HTML page. Confirm the Apps Script Web App is deployed with access set to 'Anyone' and try again.";
    }
    if (code === "EMPTY") {
      return "The service returned an empty response. Please try again in a moment.";
    }
    if (code === "NON_JSON") {
      return "The service returned an unreadable response. Please try again in a moment.";
    }
    if (code === "STORAGE") {
      return raw || "The session could not be saved in this browser.";
    }
    return raw || fallback || "Something went wrong. Please try again.";
  };

  const authErrorMessage = (error) => {
    const raw = String((error && error.message) || error || "");
    const code = (error && error.code) || "";
    if (/invalid admin credentials|invalid admin email or password|invalid credentials/i.test(raw)) {
      return "Invalid Admin Email or Password.";
    }
    if (code === "NETWORK" || code === "TIMEOUT") {
      return "Could not reach the admin service. Check your internet connection and try again.";
    }
    return normalizeErrorMessage(error, "Invalid Admin Email or Password.");
  };

/* Brevo v3 — welcome emails on newsletter signup (Transactional v3 API key) */
  const BREVO_CONFIG = {
    endpoint: "https://api.brevo.com/v3/smtp/email",
    /* Never embed an API key in client code. Operators inject it at runtime
       via window.LUREI_BREVO_API_KEY (or leave it empty: SMS/newsletter
       features fail closed instead of sending with a blank credential). */
    get apiKey() {
      try {
        return String(window.LUREI_BREVO_API_KEY || "").trim();
      } catch (error) {
        return "";
      }
    },
  };

  /* Formspree — newsletter subscriber delivery straight to
     lureiaccessories@gmail.com. TODO: paste your Formspree form ID
     (e.g. "xyzab", used as https://formspree.io/f/xyzab) to enable it.
     When empty, the handler falls back to the Brevo welcome email. */
  const FORMSPREE_FORM_ID = "";

  /* Production console policy: routine success/telemetry lines are silent by
     default. Flip the switch with localStorage.setItem("lurei_debug","true")
     (or window.LureiDebug.enable()) to see the full sync audit trail again.
     console.warn / console.error stay always-on — those are genuine failure
     signals an owner should never miss. */
  window.LureiDebug = {
    KEY: "lurei_debug",
    enabled: function () {
      try {
        return localStorage.getItem(this.KEY) === "true";
      } catch (error) {
        return false;
      }
    },
    log: function () {
      if (!this.enabled()) return;
      console.info.apply(console, arguments);
    },
    enable: function () {
      try {
        localStorage.setItem(this.KEY, "true");
      } catch (error) {}
      return true;
    },
    disable: function () {
      try {
        localStorage.removeItem(this.KEY);
      } catch (error) {}
      return true;
    },
  };

  /* ------------------------------------------------------------------ *
   * 1a. DEFAULT VERIFIED VAULT — the boutique's frozen master catalogue. *
   *                                                                     *
   * These are the verified owner products, exported verbatim from the    *
   * owner's own device records (the exact inventory that was live on the *
   * storefront before the backend went quiet). The malformed test row    *
   * ("iiehiia" — an empty-image dummy that once rode along in the export)*
   * has been removed: only genuine catalog pieces are seeded. It exists  *
   * so that a fresh *
   * deployment, a new browser, or a full storage reset can NEVER render  *
   * an empty storefront: the moment the "lurei_verified_products" vault  *
   * key is found empty, this list is written into it through the regular *
   * merge-only vault writer (ensureVerifiedVault), which then feeds the  *
   * storefront, the collections grid, the admin dashboard and the        *
   * recycle-bin workflows exactly like a hand-entered catalogue would.   *
   *                                                                     *
   * The list is only ever a SEED: once the vault is populated, the       *
   * live storage keys, IndexedDB mirror and admin saves stay fully in    *
   * charge, and this constant is never re-applied over newer state.      *
   * ------------------------------------------------------------------ */
  const DEFAULT_VERIFIED_VAULT = [
    {"id":2,"title":"Cartier Inspired Bracelet","price":30,"category":"under-30","type":"bracelets","image":"assets/products/cartier-inspired-bracelet.jpg","images":["assets/products/cartier-inspired-bracelet.jpg"],"description":"Luxury textured gold band bracelet.","badge":"","stock":null,"outOfStock":false},
    {"id":3,"title":"Crystal Ash Hoops","price":20,"category":"under-30","type":"earrings","image":"assets/products/crystal-ash-hoops.jpg","images":["assets/products/crystal-ash-hoops.jpg"],"description":"Sparkling crystal ash luxury hoops.","badge":"","stock":0,"outOfStock":false},
    {"id":7,"title":"Golden Bamboo Drops","price":30,"category":"under-30","type":"earrings","image":"assets/products/golden-bamboo-drops.jpg","images":["assets/products/golden-bamboo-drops.jpg"],"description":"Structured bamboo textured gold drop earrings.","badge":"","stock":0,"outOfStock":false},
    {"id":1,"title":"Aura Golden Stud","price":25,"category":"under-30","type":"earrings","image":"assets/products/aura-golden-stud.jpg","images":["assets/products/aura-golden-stud.jpg"],"description":"Textured gold aura stud earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":4,"title":"The Crystal Chain","price":30,"category":"under-30","type":"necklace","image":"assets/products/crystal-chain.jpg","images":["assets/products/crystal-chain.jpg"],"description":"Minimal sparkling crystal accent silver chain.","badge":"","stock":null,"outOfStock":false},
    {"id":5,"title":"Crystal Cherry Hoops","price":20,"category":"under-30","type":"earrings","image":"assets/products/crystal-cherry-hoops.jpg","images":["assets/products/crystal-cherry-hoops.jpg"],"description":"Vibrant cherry red crystal drop hoop earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":6,"title":"Golden Nova Mini Hoops","price":15,"category":"under-30","type":"earrings","image":"assets/products/golden-nova-mini-hoops.jpg","images":["assets/products/golden-nova-mini-hoops.jpg"],"description":"Mini golden starburst huggie hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":8,"title":"Lavender Bloom","price":24,"category":"under-30","type":"ring","image":"assets/products/lavender-bloom.jpg","images":["assets/products/lavender-bloom.jpg"],"description":"Lavender crystals in rose gold accents.","badge":"","stock":null,"outOfStock":false},
    {"id":9,"title":"Melted Metal Prism","price":30,"category":"under-30","type":"earrings","image":"assets/products/melted-metal-prism.jpg","images":["assets/products/melted-metal-prism.jpg"],"description":"Melted metal prism in gold luxury finish.","badge":"","stock":null,"outOfStock":false},
    {"id":10,"title":"Pearl Petals Drops","price":45,"category":"under-50","type":"earrings","image":"assets/products/pearl-petals-drops.jpg","images":["assets/products/pearl-petals-drops.jpg"],"description":"Lustrous pearl petal cluster drop earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":11,"title":"Petal Stud","price":20,"category":"under-30","type":"earrings","image":"assets/products/Petal-stud.jpg","images":["assets/products/Petal-stud.jpg"],"description":"Delicate flower petal stud earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":12,"title":"Red Stone Hoops","price":20,"category":"under-30","type":"earrings","image":"assets/products/red-stone-hoops.jpg","images":["assets/products/red-stone-hoops.jpg"],"description":"Ruby red stone retro hoop collection.","badge":"","stock":null,"outOfStock":false},
    {"id":13,"title":"Retro Red Hoops","price":45,"category":"under-50","type":"earrings","image":"assets/products/retro-red-hoops.jpg","images":["assets/products/retro-red-hoops.jpg"],"description":"Ruby red accent vintage drop hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":14,"title":"Sapphire Retro Hoops","price":30,"category":"under-30","type":"earrings","image":"assets/products/sapphire-retro-hoops.jpg","images":["assets/products/sapphire-retro-hoops.jpg"],"description":"Deep sapphire stone retro hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":15,"title":"Screw Oval Bracelet","price":35,"category":"under-50","type":"bracelets","image":"assets/products/Screw-oval bracelet.jpg","images":["assets/products/Screw-oval bracelet.jpg"],"description":"Minimalist luxury screw oval gold bangles.","badge":"","stock":null,"outOfStock":false},
    {"id":16,"title":"Seashell Toggle Chain","price":40,"category":"under-50","type":"necklace","image":"assets/products/seashell-toggle-chain.jpg","images":["assets/products/seashell-toggle-chain.jpg"],"description":"Elegant gold toggle chain with seashell charm.","badge":"","stock":null,"outOfStock":false},
    {"id":17,"title":"Serene Heart Pendant","price":45,"category":"under-50","type":"necklace","image":"assets/products/serene-heart-pendant.jpg","images":["assets/products/serene-heart-pendant.jpg"],"description":"Toggle chain with dual chains and vintage heart.","badge":"","stock":null,"outOfStock":false},
    {"id":18,"title":"Silver Selen Bangles","price":35,"category":"under-50","type":"bracelets","image":"assets/products/Silver-selen bangles.jpg","images":["assets/products/Silver-selen bangles.jpg"],"description":"Sculptural wave silver selen bangle bracelet.","badge":"","stock":null,"outOfStock":false},
    {"id":19,"title":"Silver Loop Studs","price":25,"category":"under-30","type":"earrings","image":"assets/products/Silver-Loop-studs.jpg","images":["assets/products/Silver-Loop-studs.jpg"],"description":"Minimalist luxury silver loop stud earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":20,"title":"The Eternal Love","price":35,"category":"under-50","type":"necklace","image":"assets/products/the-eternal-love.jpg","images":["assets/products/the-eternal-love.jpg"],"description":"Vintage puffy heart pendant with a classic link.","badge":"","stock":null,"outOfStock":false},
    {"id":21,"title":"The Fourth Stone Pendant","price":30,"category":"under-30","type":"necklace","image":"assets/products/the-fourth-stone-pendant.jpg","images":["assets/products/the-fourth-stone-pendant.jpg"],"description":"Minimalist single stone gold pendant chain.","badge":"","stock":null,"outOfStock":false},
    {"id":22,"title":"The Sapphire Heart Pendant","price":30,"category":"under-30","type":"necklace","image":"assets/products/the-sapphire-heart-pendant.jpg","images":["assets/products/the-sapphire-heart-pendant.jpg"],"description":"Deep sapphire stone heart gold pendant.","badge":"","stock":null,"outOfStock":false},
    {"id":23,"title":"Verdant Bloom","price":28,"category":"under-30","type":"ring","image":"assets/products/verdant-bloom.jpg","images":["assets/products/verdant-bloom.jpg"],"description":"Emerald green floral accent statement piece.","badge":"","stock":null,"outOfStock":false},
    {"id":24,"title":"Vintage Shine","price":32,"category":"under-50","type":"watch","image":"assets/products/Vintage-shine.jpg","images":["assets/products/Vintage-shine.jpg"],"description":"Celestial gold coin pendant chain.","badge":"","stock":null,"outOfStock":false},
    {"id":25,"title":"Winter Bloom","price":28,"category":"under-30","type":"rings","image":"assets/products/winter-bloom.jpg","images":["assets/products/winter-bloom.jpg"],"description":"Textured silver crystal statement ring.","badge":"","stock":null,"outOfStock":false},
    {"id":26,"title":"Zorei Zircon","price":25,"category":"under-30","type":"rings","image":"assets/products/zorei-zircon.jpg","images":["assets/products/zorei-zircon.jpg"],"description":"Solitaire olive zircon gemstone gold ring.","badge":"","stock":null,"outOfStock":false},
    {"id":27,"title":"Melted Metal Chain (in Gold)","price":130,"category":"under-150","type":"necklace","image":"assets/products/melted-metal-chain-gold.jpg","images":["assets/products/melted-metal-chain-gold.jpg"],"description":"Gold glided artistic statement collection chain.","badge":"","stock":null,"outOfStock":false},
    {"id":28,"title":"Melting Metal Chain (Silver)","price":130,"category":"under-150","type":"necklace","image":"assets/products/melting-metal-chain-silver.jpg","images":["assets/products/melting-metal-chain-silver.jpg"],"description":"Silver glided statement collection chain.","badge":"","stock":null,"outOfStock":false},
    {"id":29,"title":"Pearl Layered Pendant","price":90,"category":"under-100","type":"necklace","image":"assets/products/pearl-layered-pendant.jpg","images":["assets/products/pearl-layered-pendant.jpg"],"description":"Classic elegant design with tear drop pearl layers.","badge":"","stock":null,"outOfStock":false},
    {"id":30,"title":"Golden Luna Mini Hoops","price":18,"category":"under-30","type":"earrings","image":"assets/products/golden-luna-mini-hoops.jpg","images":["assets/products/golden-luna-mini-hoops.jpg"],"description":"Gold mini huggie hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":31,"title":"Golden Hexa Mini Hoops","price":15,"category":"under-30","type":"earrings","image":"assets/products/golden-hexa-mini-hoops.jpg","images":["assets/products/golden-hexa-mini-hoops.jpg"],"description":"Hexagonal textured gold mini hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":32,"title":"Golden Crystal Retro Hoops","price":20,"category":"under-30","type":"earrings","image":"assets/products/golden-crystal-retro-hoops.jpg","images":["assets/products/golden-crystal-retro-hoops.jpg"],"description":"Yellow sparkling crystal retro drop hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":33,"title":"Wine Drop Hoops","price":18,"category":"under-30","type":"earrings","image":"assets/products/wine-drop-hoops.jpg","images":["assets/products/wine-drop-hoops.jpg"],"description":"Vibrant wine red drop hoop earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":34,"title":"Rosé Mini Hoops","price":15,"category":"under-30","type":"earrings","image":"assets/products/rose-mini-hoops.jpg","images":["assets/products/rose-mini-hoops.jpg"],"description":"Asymmetrical rose mini huggie hoops.","badge":"","stock":null,"outOfStock":false},
    {"id":35,"title":"Luna Layered Ear Cuffs Set","price":25,"category":"under-30","type":"earrings","image":"assets/products/Luna-layered-ear cuffs-set.jpg","images":["assets/products/Luna-layered-ear cuffs-set.jpg"],"description":"Layered luxury gold ear cuff set.","badge":"","stock":null,"outOfStock":false},
    {"id":36,"title":"Honey Dew Hoops","price":18,"category":"under-30","type":"earrings","image":"assets/products/honey-dew-hoops.jpg","images":["assets/products/honey-dew-hoops.jpg"],"description":"Crystal honeydew teardrop hoop earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":37,"title":"Half Hoop Drops","price":30,"category":"under-30","type":"earrings","image":"assets/products/half-hoop-drops.jpg","images":["assets/products/half-hoop-drops.jpg"],"description":"Convertible half hoop drop earrings.","badge":"","stock":null,"outOfStock":false},
    {"id":38,"title":"Boho Chain Earring","price":35,"category":"under-50","type":"earrings","image":"assets/products/boho-chain-earring.jpg","images":["assets/products/boho-chain-earring.jpg"],"description":"Free-spirited boho chain earrings in a refined silver finish.","badge":"","stock":null,"outOfStock":false},
    {"id":39,"title":"Chain Loop Earrings","price":30,"category":"under-30","type":"earrings","image":"assets/products/chain-loop-earrings.jpg","images":["assets/products/chain-loop-earrings.jpg"],"description":"Sculptural linked loop earrings with a sleek modern edge.","badge":"","stock":null,"outOfStock":false},
    {"id":40,"title":"Chunky Silver Hoops","price":32,"category":"under-50","type":"earrings","image":"assets/products/chuncy-silver-hoops.jpg","images":["assets/products/chuncy-silver-hoops.jpg"],"description":"Bold chunky silver hoops with a lustrous satin finish.","badge":"","stock":null,"outOfStock":false},
    {"id":42,"title":"Dual Tone Oval Drops","price":40,"category":"under-50","type":"earrings","image":"assets/products/dual-tone-oval-drops-earrings.jpg","images":["assets/products/dual-tone-oval-drops-earrings.jpg"],"description":"Dual-tone oval drop earrings blending warm and cool metallics.","badge":"","stock":null,"outOfStock":false},
    {"id":43,"title":"Garnet Glare Asymmetrical Drops","price":55,"category":"under-100","type":"earrings","image":"assets/products/garnet-glare-asymmetrical-drops.jpg","images":["assets/products/garnet-glare-asymmetrical-drops.jpg"],"description":"Asymmetrical garnet drops with a rich ruby glare finish.","badge":"","stock":null,"outOfStock":false},
    {"id":44,"title":"Garnet Glare Drops","price":55,"category":"under-100","type":"earrings","image":"assets/products/garnet-glare-drops.jpg","images":["assets/products/garnet-glare-drops.jpg"],"description":"Classic garnet glare drop earrings with deep crimson stones.","badge":"","stock":null,"outOfStock":false},
    {"id":45,"title":"Garnet Glare Hollow Drops","price":60,"category":"under-100","type":"earrings","image":"assets/products/garnet-glare-hollow-drops.jpg","images":["assets/products/garnet-glare-hollow-drops.jpg"],"description":"Hollow garnet drop earrings in a radiant crimson tone.","badge":"","stock":null,"outOfStock":false},
    {"id":46,"title":"Green Crescent Earrings","price":38,"category":"under-50","type":"earrings","image":"assets/products/green-crescent-earrings.jpg","images":["assets/products/green-crescent-earrings.jpg"],"description":"Emerald crescent earrings with a soft vintage glow.","badge":"","stock":null,"outOfStock":false},
    {"id":48,"title":"Rainbow Crystal Drops","price":52,"category":"under-100","type":"earrings","image":"assets/products/rainbow-crystal-drops.jpg","images":["assets/products/rainbow-crystal-drops.jpg"],"description":"Iridescent rainbow crystal drop earrings with prismatic sparkle.","badge":"","stock":null,"outOfStock":false},
    {"id":49,"title":"Bianca Handcuff","price":45,"category":"under-50","type":"bracelets","image":"assets/products/bianca-handcuff.jpg","images":["assets/products/bianca-handcuff.jpg"],"description":"Sculptural bianca handcuff bracelet in a statement silhouette.","badge":"","stock":null,"outOfStock":false},
    {"id":50,"title":"Cleopatra Handcuff","price":65,"category":"under-100","type":"bracelets","image":"assets/products/cleopatra-handcuff.jpg","images":["assets/products/cleopatra-handcuff.jpg"],"description":"Regal cleopatra handcuff bracelet with bold engraved detailing.","badge":"","stock":null,"outOfStock":false},
    {"id":51,"title":"Kelly Gold Handcuff","price":48,"category":"under-50","type":"bracelets","image":"assets/products/kelly-gold-handcuff.jpg","images":["assets/products/kelly-gold-handcuff.jpg"],"description":"Opulent gold handcuff bracelet with a flawless mirror shine.","badge":"","stock":null,"outOfStock":false},
    {"id":52,"title":"Melted Gold Handcuff","price":65,"category":"under-100","type":"bracelets","image":"assets/products/melted-gold-handcuff.jpg","images":["assets/products/melted-gold-handcuff.jpg"],"description":"Artistic melted gold handcuff bracelet in a fluid luxury form.","badge":"","stock":null,"outOfStock":false},
  ];

  /* Source-of-truth catalogue manifest. Every physical file under
     assets/products is mapped here to the verified catalogue row that owns
     it (title, price, category, type, description and relative image path).
     The lowercase luna-layered-ear-cuffs-set.jpg is a byte-identical alias
     of the id-35 "Luna Layered Ear Cuffs Set" asset, so it inherits the same
     metadata instead of creating a duplicate storefront product. */
  const CATALOG_SOURCE_ALIASES = [
    {
      "file": "assets/products/luna-layered-ear-cuffs-set.jpg",
      "aliasOf": "assets/products/Luna-layered-ear cuffs-set.jpg",
    },
  ];
  const CATALOG_SOURCE_MANIFEST = (function () {
    var rows = DEFAULT_VERIFIED_VAULT.map(function (product) {
      return {
        file: product.image,
        id: product.id,
        title: product.title,
        price: product.price,
        category: product.category,
        type: product.type,
        description: product.description,
      };
    });
    var byFile = {};
    rows.forEach(function (row) { byFile[row.file] = row; });
    CATALOG_SOURCE_ALIASES.forEach(function (alias) {
      var target = byFile[alias.aliasOf];
      if (!target) return;
      rows.push({
        file: alias.file,
        id: target.id,
        title: target.title,
        price: target.price,
        category: target.category,
        type: target.type,
        description: target.description,
        aliasOf: alias.aliasOf,
        alias: true,
      });
    });
    return rows;
  })();

  /* ------------------------------------------------------------------ *
   * 1a-ii. Verified catalogue allowlist (the ONLY 50 products)
   *
   * Every storefront/read/write path resolves products against this frozen
   * map keyed by the verified Product ID or its canonical assets/products/
   * image. Any row without a verified id or verified photo path is rejected
   * before it can reach storage, the DOM, Sheets writes or cart/wishlist.
   * ------------------------------------------------------------------ */
  const MAX_CATALOGUE_PRICE = 10000;
  const MAX_CATALOGUE_STOCK = 1000000;

  const normalizeVerifiedLookupKey = function (value) {
    if (typeof value !== "string") return "";
    var key = value.trim();
    if (!key) return "";
    key = key.split(/[?#]/)[0].replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    return key.toLowerCase();
  };

  const VERIFIED_BY_ID = {};
  const VERIFIED_BY_IMAGE = {};

  const registerVerifiedImageKey = function (key, row) {
    if (!key || !row) return;
    VERIFIED_BY_IMAGE[key] = row;
    var leaf = key.split("/").pop();
    if (leaf && !VERIFIED_BY_IMAGE[leaf]) VERIFIED_BY_IMAGE[leaf] = row;
  };

  DEFAULT_VERIFIED_VAULT.forEach(function (row) {
    var canonical = {
      id: row.id,
      title: row.title,
      price: row.price,
      category: row.category,
      type: row.type,
      image: row.image,
      images: [row.image],
      description: row.description,
    };
    VERIFIED_BY_ID[String(row.id)] = canonical;
    registerVerifiedImageKey(normalizeVerifiedLookupKey(row.image), canonical);
  });

  CATALOG_SOURCE_MANIFEST.forEach(function (entry) {
    if (!entry || !entry.alias) return;
    var target = VERIFIED_BY_ID[String(entry.id)];
    if (!target) return;
    registerVerifiedImageKey(normalizeVerifiedLookupKey(entry.file), target);
  });

  const isAllowlistedProductId = function (id) {
    if (id === null || id === undefined) return false;
    var key = String(id).trim();
    if (!key) return false;
    return Object.prototype.hasOwnProperty.call(VERIFIED_BY_ID, key);
  };

  /* Admin-created products are integer ids above the verified range (1..52).
     Gap ids inside the verified range (41, 47) stay permanently rejected. */
  const isAdminProductId = function (id) {
    if (id === null || id === undefined) return false;
    var key = String(id).trim();
    if (!/^\d+$/.test(key) || key.length > 12) return false;
    var num = Number(key);
    if (!isFinite(num) || Math.floor(num) !== num || num <= 52) return false;
    return String(num) === key;
  };

  const isAddressableProductId = function (id) {
    return isAllowlistedProductId(id) || isAdminProductId(id);
  };

  const verifiedRowById = function (id) {
    if (!isAllowlistedProductId(id)) return null;
    return VERIFIED_BY_ID[String(id).trim()] || null;
  };

  const canonicalVerifiedImage = function (value) {
    var key = normalizeVerifiedLookupKey(value);
    if (!key) return "";
    var row = VERIFIED_BY_IMAGE[key] || null;
    return row ? row.image : "";
  };

  const resolveVerifiedProductRow = function (raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var hasId = raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== "";
    if (hasId) {
      var idKey = String(raw.id).trim();
      if (!/^\d+$/.test(idKey)) return null;
      return VERIFIED_BY_ID[idKey] || null;
    }
    var candidates = [];
    var addCandidate = function (value) {
      if (typeof value === "string" && value.trim()) candidates.push(value);
    };
    var addGallery = function (value) {
      if (Array.isArray(value)) {
        value.forEach(addGallery);
        return;
      }
      if (typeof value !== "string") return;
      value.split(/\s*\|\s*/).forEach(addCandidate);
    };
    addCandidate(raw.image);
    addCandidate(raw.img);
    addCandidate(raw.image_url);
    addCandidate(raw.Image);
    addCandidate(raw["Image URL"]);
    addGallery(raw.images);
    addGallery(raw.Images);
    addGallery(raw.gallery);
    addGallery(raw.Gallery);
    for (var i = 0; i < candidates.length; i++) {
      var row = VERIFIED_BY_IMAGE[normalizeVerifiedLookupKey(candidates[i])];
      if (row) return row;
    }
    return null;
  };

  const resolveProductIdentity = function (raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    var hasId = raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== "";
    if (hasId) {
      var idKey = String(raw.id).trim();
      if (!/^\d+$/.test(idKey)) return null;
      if (Object.prototype.hasOwnProperty.call(VERIFIED_BY_ID, idKey)) {
        return { kind: "verified", id: idKey, verified: VERIFIED_BY_ID[idKey] };
      }
      if (isAdminProductId(idKey)) {
        return { kind: "admin", id: idKey, verified: null };
      }
      return null;
    }
    var verified = resolveVerifiedProductRow(raw);
    if (verified) return { kind: "verified", id: String(verified.id), verified: verified };
    return null;
  };

  /* ------------------------------------------------------------------ *
   * 1b. Google Apps Script backend client
   *
   * Replaces the previous Supabase client with the same surface, so the
   * storefront, the editor and the dashboard call it unchanged. Everything
   * goes to one Web App URL; the action name decides which Sheet tab is hit.
   *
   * Product catalogue + completed orders live in Sheets. The cart, the
   * wishlist and the currency choice stay in LocalStorage on purpose: they
   * are per-device, and a guest cart is not data the boutique should store.
   * ------------------------------------------------------------------ */
  const gasEndpoint = (action, withKey) => {
    const base = String(CONFIG.APPS_SCRIPT_URL || "").trim();
    if (!base) return "";
    const url = new URL(base, window.location.href);
    url.searchParams.set("action", action);
    /* Orders carry names, emails, phones and addresses, so those reads are
       keyed too - a bare GET would publish the customer list to anyone.
       The key is the runtime token from the verified signIn response; it is
       never hardcoded and is only attached when the caller opts in. */
    if (withKey) {
      const token = readAdminToken();
      if (token) url.searchParams.set("apiKey", token);
    }
    return url.toString();
  };

  /* Same-origin relay through the Vercel serverless function (api/gas.js).
     Used as the fallback when the browser blocks the direct Apps Script
     cross-origin fetch/redirect. It returns readable JSON (never opaque). */
  const gasProxyEndpoint = (action, withKey) => {
    const path = String(CONFIG.APPS_SCRIPT_PROXY_PATH || "/api/gas").trim();
    if (!path) return "";
    try {
      const base = window.location.origin && window.location.origin !== "null"
        ? window.location.origin
        : window.location.href;
      const url = new URL(path, base);
      url.searchParams.set("action", action);
      if (withKey) {
        const token = readAdminToken();
        if (token) url.searchParams.set("apiKey", token);
      }
      return url.toString();
    } catch {
      return "";
    }
  };

  const gasConfigured = () => !!String(CONFIG.APPS_SCRIPT_URL || "").trim();

  /** Apps Script ignores HTTP status codes, so errors arrive as __status.
      Some deployments answer { error } without a stamp instead — either
      shape is a refusal, never a silent success. */
  const unwrapGas = (payload) => {
    const status = payload && payload.__status;
    if (status && Number(status) >= 400) {
      const message = String((payload && payload.error) || `Apps Script HTTP ${status}`);
      const authish =
        Number(status) === 401 ||
        /unauthorized|invalid admin credentials|invalid admin email or password|admin sign-in required/i.test(message);
      throw makeCodedError(message, authish ? "AUTH" : "API_" + Number(status));
    }
    if (payload && !Array.isArray(payload) && payload.error) {
      const message = String(payload.error);
      const authish = /unauthorized|invalid admin credentials|invalid admin email or password|admin sign-in required/i.test(message);
      throw makeCodedError(message, authish ? "AUTH" : "API");
    }
    /* Fail closed on explicit refusal envelopes even if a deployment omits
       the error text. An { ok: false } payload is never a success. */
    if (payload && !Array.isArray(payload) && typeof payload === "object" && payload.ok === false) {
      const message = String(
        payload.error || payload.message || "The Apps Script backend refused the request."
      );
      const authish = /unauthorized|invalid admin credentials|invalid admin email or password|admin sign-in required/i.test(message);
      throw makeCodedError(message, authish ? "AUTH" : "API");
    }
    return payload;
  };

  const gasRequest = async (action, body, withKey, options) => {
    const opts = options && typeof options === "object" ? options : {};
    /* Admin actions fail fast unless this tab holds a server-issued token. */
    const runtimeToken = withKey ? readAdminToken() : "";
    if (withKey && !runtimeToken) {
      throw new Error("Admin sign-in required.");
    }
    /* One request key per logical call, reused by every transport attempt and
       retry below. The server caches successful mutations under this key, so a
       transient 5xx/retry can never apply the same delete/add/restore twice. */
    const requestKey = (() => {
      try {
        if (window.crypto && typeof window.crypto.randomUUID === "function") {
          return "rq-" + window.crypto.randomUUID();
        }
      } catch {}
      return "rq-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10) +
        Math.random().toString(36).slice(2, 10);
    })();
    const sendBody =
      body && typeof body === "object" && !Array.isArray(body)
        ? Object.assign({}, body, { requestKey: body.requestKey || requestKey })
        : body;
    /* Zero-glitch sync: every request carries cache:'no-store' plus a
       ?_t=Date.now() buster (appended in gasEndpoint callers and here as a
       fallback), and transient Apps Script failures (script lock, quota HTML
       error pages, 429/5xx) are retried once after 1s instead of surfacing
       as UI errors. Writes stay idempotent by Order ID, so the retry is safe. */
    const isTransientGasError = (err) => {
      const code = (err && err.code) || "";
      if (err && err.noRetry) return false;
      if (code === "NETWORK" || code === "AUTH" || code === "STORAGE") return false;
      if (/^API_(429|500|502|503|504)$/.test(code)) return true;
      if (
        code === "TIMEOUT" ||
        code === "HTML" ||
        code === "NON_JSON" ||
        code === "EMPTY" ||
        code === "HTTP_429" ||
        code === "HTTP_500" ||
        code === "HTTP_502" ||
        code === "HTTP_503" ||
        code === "HTTP_504"
      ) {
        return true;
      }
      const msg = String((err && err.message) || err || "");
      return (
        /lock/i.test(msg) ||
        /timeout|timed out|abort/i.test(msg) ||
        /service (error|unavailable)|transient|try again|temporar/i.test(msg) ||
        /HTTP (429|500|502|503|504)/.test(msg) ||
        /<!DOCTYPE|<html/i.test(msg) ||
        /ScriptError|Exception: /.test(msg)
      );
    };
    const isTransportFallbackError = (err) => {
      const code = (err && err.code) || "";
      if (code === "CONFIG" || code === "AUTH" || code === "STORAGE" || code === "API") {
        return false;
      }
      if (code === "NETWORK" || code === "TIMEOUT" || code === "HTML" || code === "NON_JSON" || code === "EMPTY") {
        return true;
      }
      if (code === "HTTP_403" || code === "HTTP_404" || code === "HTTP_429") return true;
      return /^HTTP_5\d\d$/.test(code);
    };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const withBuster = (url) => {
      try {
        const u = new URL(url, window.location.href);
        u.searchParams.set("_t", String(Date.now()));
        return u.toString();
      } catch {
        const sep = url.indexOf("?") === -1 ? "?" : "&";
        return url + sep + "_t=" + Date.now();
      }
    };

    const executeTransport = async (transport, method) => {
      const rawEndpoint =
        transport === "proxy" ? gasProxyEndpoint(action, withKey) : gasEndpoint(action, withKey);
      const endpoint = withBuster(rawEndpoint);
      if (!endpoint) throw makeCodedError("APPS_SCRIPT_URL not configured", "CONFIG");
      const startedAt = Date.now();
      const baseDiag = {
        action,
        transport,
        method,
        status: null,
        finalUrl: endpoint,
        responseType: "",
        contentType: "",
        durationMs: 0,
      };

      /* CORS-simple request: redirect:"follow", no custom preflight headers,
         text/plain;charset=utf-8 POST body so Apps Script can parse it. */
      const requestOptions = sendBody
        ? {
            method: "POST",
            cache: "no-store",
            redirect: "follow",
            credentials: "omit",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify(
              withKey ? Object.assign({ apiKey: runtimeToken }, sendBody) : sendBody
            ),
          }
        : {
            method: "GET",
            cache: "no-store",
            redirect: "follow",
            credentials: "omit",
          };

      let response;
      try {
        response = await fetchWithTimeout(
          endpoint,
          requestOptions,
          Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : CONFIG.REQUEST_TIMEOUT_MS,
          transport === "proxy" ? "Lurei admin relay" : "Google Apps Script backend"
        );
      } catch (fetchError) {
        logGasDiagnostic("warn", Object.assign({}, baseDiag, {
          durationMs: Date.now() - startedAt,
          error: (fetchError && (fetchError.code || fetchError.name || fetchError.message)) || "network",
        }));
        throw fetchError;
      }

      const status = response.status;
      const finalUrl = response.url || endpoint;
      const responseType = response.type || "";
      const contentType =
        (response.headers && typeof response.headers.get === "function" &&
          response.headers.get("content-type")) ||
        "";
      const diag = {
        action,
        transport,
        method,
        status,
        finalUrl,
        responseType,
        contentType,
        durationMs: Date.now() - startedAt,
      };

      if (/^opaque/.test(responseType) || !status) {
        const opaqueError = makeCodedError(
          "Google Apps Script returned an opaque response that could not be read.",
          "NETWORK"
        );
        opaqueError.diagnostic = diag;
        logGasDiagnostic("warn", Object.assign({}, diag, { error: "OPAQUE" }));
        throw opaqueError;
      }

      if (!response.ok) {
        /* Relay and deployment failures usually carry a JSON { error } body;
           read it so the operator sees the real refusal (AUTH/HTTP code)
           instead of a bare status line. */
        let errorText = "";
        try {
          errorText = await response.text();
        } catch {}
        let parsedError = null;
        if (errorText && errorText.trim()) {
          try {
            parsedError = JSON.parse(errorText);
          } catch {}
        }
        const detail =
          parsedError && typeof parsedError === "object" && !Array.isArray(parsedError)
            ? String(parsedError.error || parsedError.message || "").trim()
            : "";
        const authish =
          status === 401 ||
          (!!detail &&
            /unauthorized|invalid admin credentials|invalid admin email or password|admin sign-in required/i.test(detail));
        let errorCode = authish ? "AUTH" : "HTTP_" + status;
        let errorMessage;
        if (authish) {
          errorMessage = detail || "Unauthorized";
        } else if (status === 404) {
          errorMessage = detail
            ? `Google Apps Script responded with HTTP 404: ${detail}`
            : "Google Apps Script responded with HTTP 404 (deployment not found).";
        } else {
          errorMessage = detail
            ? `Google Apps Script responded with HTTP ${status}: ${detail}`
            : `Google Apps Script responded with HTTP ${status}`;
        }
        const httpError = makeCodedError(errorMessage, errorCode);
        httpError.status = status;
        httpError.diagnostic = diag;
        logGasDiagnostic("warn", Object.assign({}, diag, { error: errorCode }));
        throw httpError;
      }

      let text = "";
      try {
        text = await response.text();
      } catch (readError) {
        const readFailure = makeCodedError(
          "Could not read the response from Google Apps Script.",
          "NETWORK",
          readError
        );
        logGasDiagnostic("warn", Object.assign({}, diag, { durationMs: Date.now() - startedAt, error: "READ" }));
        throw readFailure;
      }

      if (!text || !text.trim()) {
        logGasDiagnostic("warn", Object.assign({}, diag, { durationMs: Date.now() - startedAt, error: "EMPTY" }));
        const emptyError = makeCodedError("Google Apps Script returned an empty response.", "EMPTY");
        emptyError.noRetry = false;
        throw emptyError;
      }

      /* Apps Script quota/lock failures arrive as an HTML error page with
         HTTP 200 — detect the markup and treat it as transient so the
         retry below fires instead of JSON.parse throwing a confusing error. */
      if (/^\s*</.test(text) && /<!DOCTYPE|<html/i.test(text)) {
        logGasDiagnostic("warn", Object.assign({}, diag, { durationMs: Date.now() - startedAt, error: "HTML" }));
        throw makeCodedError(
          "Apps Script returned an unexpected HTML page; confirm the Web App is deployed with access 'Anyone'.",
          "HTML"
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        logGasDiagnostic("warn", Object.assign({}, diag, { durationMs: Date.now() - startedAt, error: "NON_JSON" }));
        throw makeCodedError("Apps Script returned non-JSON; retrying", "NON_JSON");
      }

      try {
        const result = unwrapGas(parsed);
        logGasDiagnostic("info", diag);
        return result;
      } catch (apiError) {
        logGasDiagnostic("warn", Object.assign({}, diag, {
          durationMs: Date.now() - startedAt,
          error: (apiError && apiError.code) || "API",
        }));
        throw apiError;
      }
    };

    const attempt = async () => {
      const method = sendBody ? "POST" : "GET";
      /* Same-origin relay first by default: it avoids cross-origin redirect
         blocking and fails over quickly. Direct is only used when explicitly
         requested (proxyFirst:false) or as a fallback for a missing relay. */
      const primary = opts.proxyFirst === false ? "direct" : "proxy";
      const fallback = primary === "proxy" ? "direct" : "proxy";
      let firstError = null;
      try {
        return await executeTransport(primary, method);
      } catch (error) {
        firstError = error;
      }
      if (!isTransportFallbackError(firstError)) throw firstError;
      /* Never stack a second full timeout after the relay already timed out;
         surface the timeout so cached/local UI can stay useful. */
      if (primary === "proxy" && firstError && firstError.code === "TIMEOUT") {
        throw firstError;
      }

      try {
        return await executeTransport(fallback, method);
      } catch (secondError) {
        if (!isTransportFallbackError(secondError)) throw secondError;
        const directError = primary === "direct" ? firstError : secondError;
        const proxyError = primary === "proxy" ? firstError : secondError;
        const directCode = (directError && directError.code) || "NETWORK";
        const proxyCode = (proxyError && proxyError.code) || "NETWORK";
        /* If the relay is simply absent (static host without /api/gas), keep
           the direct failure code so the UI explains the real cause. */
        const finalCode =
          proxyCode === "HTTP_404" && directCode !== "HTTP_404"
            ? directCode
            : directCode === "NETWORK" || proxyCode === "NETWORK"
              ? (directCode === "TIMEOUT" ? "TIMEOUT" : "NETWORK")
              : proxyCode || directCode;
        const detailFromFailure = (failure, code) => {
          if (!failure || !failure.message || code === "NETWORK") return "";
          return String(failure.message).trim();
        };
        const detailMessage =
          detailFromFailure(proxyError, proxyCode) ||
          detailFromFailure(directError, directCode);
        const combined = makeCodedError(
          detailMessage && finalCode !== "NETWORK"
            ? detailMessage
            : "Could not reach the Apps Script backend (direct: " +
              directCode +
              ", relay: " +
              proxyCode +
              ").",
          finalCode
        );
        combined.cause = proxyError;
        if (finalCode === "NETWORK" || finalCode === "TIMEOUT") combined.noRetry = true;
        logGasDiagnostic("error", {
          action,
          transport: "direct+proxy",
          method,
          status: null,
          finalUrl: "",
          responseType: "",
          contentType: "",
          durationMs: null,
          error: finalCode + " (direct " + directCode + ", relay " + proxyCode + ")",
        });
        throw combined;
      }
    };

    try {
      return await attempt();
    } catch (firstError) {
      if (
        opts.noRetry ||
        (firstError && firstError.code === "TIMEOUT") ||
        !isTransientGasError(firstError)
      ) {
        throw firstError;
      }
      await sleep(1000);
      return await attempt();
    }
  };

  /* Catalogue mutations are optimistic: the local store/UI has already
     committed, so live sync uses the same-origin relay first, a short timeout
     and a single attempt. The background queue retries later without ever
     stalling a save/delete/restore/exit flow. */
  const gasSyncRequest = (action, body, withKey) =>
    gasRequest(action, body, withKey, {
      timeoutMs: CONFIG.GAS_SYNC_TIMEOUT_MS,
      proxyFirst: true,
      noRetry: true,
    });

  const ADMIN_SESSION_KEY = "adminLoggedIn";
  const SESSION_DETAIL_KEY = "lurei_gas_admin_session";
  const ADMIN_PREVIEW_STORAGE_KEY = "isAdminLoggedIn";

  const clearAdminSessionState = () => {
    try {
      sessionStorage.removeItem(ADMIN_SESSION_KEY);
      sessionStorage.removeItem(SESSION_DETAIL_KEY);
      sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    } catch {}
    try {
      localStorage.removeItem(ADMIN_PREVIEW_STORAGE_KEY);
    } catch {}
    writeAdminToken("");
  };

  const normalizeCatalogueMeta = (payload) => {
    const meta = { deletedIds: [], tombstones: [], revision: 0, hasMeta: false };
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return meta;
    if (Array.isArray(payload.deletedIds)) {
      meta.deletedIds = payload.deletedIds
        .map((id) => String(id === null || id === undefined ? "" : id).trim())
        .filter(Boolean);
      meta.hasMeta = true;
    }
    if (Array.isArray(payload.tombstones)) {
      meta.tombstones = payload.tombstones;
      meta.hasMeta = true;
    }
    if (payload.revision !== undefined && isFinite(Number(payload.revision))) {
      meta.revision = Number(payload.revision);
    }
    return meta;
  };

  const gasBackend = {
    isConfigured: () => gasConfigured(),

    /* A backend session requires BOTH the per-tab admin flag and the runtime
       token issued by the server-validated signIn action. Clearing the flag
       alone cannot keep using a stale token, and clearing the token locks
       every admin endpoint immediately. */
    getSession: () => {
      if (!gasConfigured()) return null;
      try {
        const token = readAdminToken();
        if (!token) return null;
        const flag = sessionStorage.getItem(ADMIN_SESSION_KEY);
        if (flag !== "true") return null;
        try {
          return JSON.parse(sessionStorage.getItem(SESSION_DETAIL_KEY) || "null") || { role: "admin" };
        } catch {
          return { role: "admin" };
        }
      } catch {
        return null;
      }
    },
    getToken: () => readAdminToken(),
    clearSession: () => {
      clearAdminSessionState();
    },

    /* Public signIn call: the server verifies the operator login against its
       configured credentials and requires it to return a short-lived signed
       runtime token. Only after a token arrives do we raise the admin flag +
       session detail. */
    signIn: async (email, password) => {
      if (!gasConfigured()) {
        throw makeCodedError("APPS_SCRIPT_URL is not configured.", "CONFIG");
      }
      let data;
      try {
        data = await gasRequest("signIn", { email, password });
      } catch (error) {
        clearAdminSessionState();
        throw makeCodedError(
          normalizeErrorMessage(error, "Invalid Admin Email or Password."),
          (error && error.code) || "AUTH"
        );
      }
      const session = data && data.session ? data.session : data;
      const token =
        session && typeof session.token === "string" ? session.token.trim() : "";
      if (!token) {
        clearAdminSessionState();
        throw makeCodedError("Admin sign-in did not return a server token.", "AUTH");
      }
      const detail = {
        role: (session && session.role) || "admin",
        email: (session && session.email) || String(email || "").trim(),
      };
      let stored = false;
      try {
        writeAdminToken(token);
        sessionStorage.setItem(ADMIN_SESSION_KEY, "true");
        sessionStorage.setItem(SESSION_DETAIL_KEY, JSON.stringify(detail));
        stored =
          readAdminToken() === token &&
          sessionStorage.getItem(ADMIN_SESSION_KEY) === "true";
      } catch {}
      if (!stored) {
        clearAdminSessionState();
        throw makeCodedError(
          "Admin session could not be saved in this browser. Allow site storage and try again.",
          "STORAGE"
        );
      }
      return { session: Object.assign({ token }, detail), ...detail };
    },

    /* Server-verified session probe. Used by the dashboard to catch a revoked
       or rotated server signing key before showing stale data. */
    health: async () => {
      if (!gasConfigured()) throw makeCodedError("APPS_SCRIPT_URL not configured.", "CONFIG");
      if (!readAdminToken()) throw makeCodedError("Admin sign-in required.", "AUTH");
      return gasRequest("health", null, true);
    },

    describeError: (error, fallback) => normalizeErrorMessage(error, fallback),
    describeAuthError: (error) => authErrorMessage(error),

    /* Shopper checkout — public by design, so this sends no api key.
       Uses the same readable transport chain as admin calls: CORS-simple
       direct POST (text/plain;charset=utf-8 + redirect follow + no-store +
       ?_t buster), then the same-origin /api/gas relay if the browser blocks
       the direct response. No opaque no-cors fake-success path is used: the
       Sheet append is only reported ok when its JSON response was read. */
    insertOrder: async (order) => {
      if (!gasConfigured()) {
        return { skipped: true, reason: "not-configured" };
      }
      const record = order && typeof order === "object" ? order : {};
      const itemsArray = Array.isArray(record.items) ? record.items : [];
      let itemsText = "";
      try {
        itemsText = JSON.stringify(itemsArray);
      } catch {
        itemsText = "";
      }
      /* Canonical nested record plus flat aliases beside it. Insert variants
         read top-level keys under different spellings ("Total Amount" vs
         totalAmount vs total, "Delivery Address" vs deliveryAddress, ...),
         and every reader ignores keys it doesn't know — so the superset can
         only add matches, never break the established action+order contract.
         IDs stay timestamp-based (a 5-digit random has a 90k space and
         collides fast); dates stay ISO (locale strings don't parse
         reliably); status stays lowercase like every other reader. */
      const payload = {
        action: "insertOrder",
        order: record,
        orderId: record.orderId,
        "Order ID": record.orderId,
        customerName: record.customerName,
        "Customer Name": record.customerName,
        customer: record.customerName,
        email: record.email,
        "Email": record.email,
        phone: record.phone,
        "Phone": record.phone,
        items: itemsArray,
        "Items Purchased": itemsText,
        Items: itemsText,
        totalAED: record.totalAED,
        total: record.totalAED,
        "Total Amount": record.totalAED,
        totalAmount: record.totalAED,
        address: record.address,
        "Delivery Address": record.address,
        deliveryAddress: record.address,
        status: record.status,
        "Status": record.status,
        date: record.date || record.createdAt,
        createdAt: record.createdAt,
        "Date": record.date || record.createdAt,
        payment: record.payment,
        paymentMethod: record.paymentMethod,
      };
      const confirmed = await gasRequest("insertOrder", payload);
      return { ok: true, confirmed: true, response: confirmed };
    },

    /** Public: this is the catalogue the storefront renders from.
        Returns the raw payload + explicit-empty metadata so a verified 0-row
        Products sheet is distinguishable from transport/auth/parse failures. */
    fetchProductsResult: async () => {
      if (!gasConfigured()) throw new Error("APPS_SCRIPT_URL not configured");
      const data = unwrapGas(await gasRequest("products"));
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        !Array.isArray(data.products)
      ) {
        throw makeCodedError(
          "Sheets API returned a malformed catalogue response (missing products array).",
          "API"
        );
      }
      const rows = data.products;
      const catalogueMeta = normalizeCatalogueMeta(data);
      return {
        products: rows,
        explicitEmpty: rows.length === 0,
        meta: {
          sheetName: typeof data.sheetName === "string" ? data.sheetName : "",
          rowCount:
            data.rowCount !== undefined && isFinite(Number(data.rowCount))
              ? Number(data.rowCount)
              : rows.length,
          usableCount:
            data.usableCount !== undefined && isFinite(Number(data.usableCount))
              ? Number(data.usableCount)
              : rows.length,
          rejectedCount: Number(data.rejectedCount) || 0,
          skippedInactiveCount: Number(data.skippedInactiveCount) || 0,
          skippedDeletedCount: Number(data.skippedDeletedCount) || 0,
          deletedIds: catalogueMeta.deletedIds,
          tombstones: catalogueMeta.tombstones,
          revision: catalogueMeta.revision,
          rejectedSamples: Array.isArray(data.rejectedSamples)
            ? data.rejectedSamples.slice(0, 5)
            : [],
          reason: typeof data.reason === "string" ? data.reason : "",
          message: typeof data.message === "string" ? data.message : "",
        },
      };
    },

    fetchProducts: async () => {
      if (!gasConfigured()) throw new Error("APPS_SCRIPT_URL not configured");
      const data = unwrapGas(await gasRequest("products"));
      if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.products)) {
        throw makeCodedError(
          "Sheets API returned a malformed catalogue response (missing products array).",
          "API"
        );
      }
      return data.products;
    },

    /* Admin-only read: orders carry customer PII, so a runtime token is
       required and attached to the GET query by gasEndpoint(). Missing token
       fails fast before any network request is made. */
    fetchOrdersResult: async () => {
      if (!gasConfigured()) {
        return { orders: [], deletedIds: [], tombstones: [], revision: 0, hasMeta: false };
      }
      if (!readAdminToken()) throw new Error("Admin sign-in required.");
      const unwrapped = await gasRequest("orders", null, true);
      /* The deployed Web App returns the order list as a bare JSON array of
         sheet rows; local envelope builds answer { orders: [...], deletedIds,
         tombstones, revision }. Accept both, and surface an error payload
         instead of a silent blank table. */
      if (Array.isArray(unwrapped)) {
        return { orders: unwrapped, deletedIds: [], tombstones: [], revision: 0, hasMeta: false };
      }
      if (unwrapped && unwrapped.error) throw new Error(String(unwrapped.error));
      const meta = normalizeCatalogueMeta(unwrapped);
      return {
        orders: Array.isArray(unwrapped && unwrapped.orders) ? unwrapped.orders : [],
        deletedIds: meta.deletedIds,
        tombstones: meta.tombstones,
        revision: meta.revision,
        hasMeta: meta.hasMeta,
      };
    },

    fetchOrders: async () => {
      const result = await gasBackend.fetchOrdersResult();
      return Array.isArray(result.orders) ? result.orders : [];
    },

    /* Confirmed Monthly Report log, read from the server-side "Archived
       Orders" tab so every device sees the same filed sales. Accepts both the
       bare-array and enveloped shapes. */
    fetchCompletedOrdersResult: async () => {
      if (!gasConfigured()) {
        return { orders: [], archivedOrders: [], deletedIds: [], tombstones: [], revision: 0, hasMeta: false };
      }
      if (!readAdminToken()) throw new Error("Admin sign-in required.");
      const unwrapped = await gasRequest("listArchivedOrders", null, true);
      if (Array.isArray(unwrapped)) {
        return {
          orders: unwrapped,
          archivedOrders: unwrapped,
          deletedIds: [],
          tombstones: [],
          revision: 0,
          hasMeta: false,
        };
      }
      if (unwrapped && unwrapped.error) throw new Error(String(unwrapped.error));
      const meta = normalizeCatalogueMeta(unwrapped);
      const rows = Array.isArray(unwrapped && unwrapped.archivedOrders)
        ? unwrapped.archivedOrders
        : Array.isArray(unwrapped && unwrapped.orders)
          ? unwrapped.orders
          : [];
      return {
        orders: rows,
        archivedOrders: rows,
        deletedIds: meta.deletedIds,
        tombstones: meta.tombstones,
        revision: meta.revision,
        hasMeta: meta.hasMeta,
      };
    },

    fetchCompletedOrders: async () => {
      const result = await gasBackend.fetchCompletedOrdersResult();
      return Array.isArray(result.orders) ? result.orders : [];
    },

    updateOrder: (orderId, status) =>
      gasRequest("updateOrderStatus", { orderId, status }, true),

    /* Canonical status writer the admin dashboard calls. Accepts either
       casing ("Delivered"/"delivered") and always persists Title Case, which
       is what the Sheet's Status column and the dashboard toast display. */
    updateOrderStatus: (orderId, status) => {
      const next = String(status || "").toLowerCase() === "delivered" ? "Delivered" : "Pending";
      return gasRequest("updateOrderStatus", { orderId, status: next }, true);
    },

    getAppsScriptUrl: () => String(CONFIG.APPS_SCRIPT_URL || "").trim(),
    getProxyUrl: () => gasProxyEndpoint("products", false),
    request: (action, body, withKey) => gasRequest(action, body, withKey),

    /* Called with the whole order record, not an id — the dashboard assembles
       it from the row. Filing means an upsert onto the completed log keyed by
       order_id, so filing the same sale twice updates the one entry. */
    archiveOrder: (record) => {
      const order = record && typeof record === "object" ? record : { orderId: String(record) };
      return gasRequest("archiveOrder", { order }, true);
    },

    /* Delete is idempotent by Order ID: server-side deleteOrder_ archives a
       full snapshot into Archived Orders before removing the live row (unless
       the archived ID was permanently deleted), so deleting never silently
       loses the order. The id is trimmed before send, the request rides
       gasRequest (no-store + ?_t buster, auto-retry up to 2 attempts on
       transient lock/HTML/5xx errors), and a "No order with id" reply means
       the row is already gone — treated as success so the dashboard never
       reports "refused" for a delete that already happened. */
    deleteOrder: async (orderId) => {
      const id = String(orderId === undefined || orderId === null ? "" : orderId).trim();
      if (!id) throw new Error("deleteOrder needs an orderId.");
      try {
        return await gasRequest("deleteOrder", { orderId: id }, true);
      } catch (error) {
        if (/No order with id/i.test(String((error && error.message) || error || ""))) {
          return { ok: true, alreadyGone: true, deletedId: id };
        }
        throw error;
      }
    },
    /* Monthly Report Permanent Delete: removes the archived row and any live
       copy, and tombstones both record types so the order can never resurrect. */
    deleteCompletedOrder: async (orderId) => {
      const id = String(orderId === undefined || orderId === null ? "" : orderId).trim();
      if (!id) throw new Error("deleteCompletedOrder needs an orderId.");
      try {
        return await gasRequest("deleteArchivedOrder", { orderId: id }, true);
      } catch (error) {
        const message = String((error && error.message) || error || "");
        if (/No (?:archived )?order with id/i.test(message)) {
          return { ok: true, alreadyGone: true, deletedId: id };
        }
        throw error;
      }
    },
    /* Explicit admin Restore from Monthly Report: writes the archived snapshot
       back to the live Orders tab and clears the live order tombstone. */
    restoreArchivedOrder: async (orderId, snapshot) => {
      const id = String(orderId === undefined || orderId === null ? "" : orderId).trim();
      if (!id) throw new Error("restoreArchivedOrder needs an orderId.");
      const payload = { orderId: id };
      if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
        payload.snapshot = snapshot;
      }
      return gasRequest("restoreArchivedOrder", payload, true);
    },
    /* Rollback-only removal of a filed archive row (no tombstone is created)
       so a failed live delete can undo the filing and be retried later. */
    removeArchivedOrder: async (orderId) => {
      const id = String(orderId === undefined || orderId === null ? "" : orderId).trim();
      if (!id) throw new Error("removeArchivedOrder needs an orderId.");
      try {
        return await gasRequest("removeArchivedOrder", { orderId: id }, true);
      } catch (error) {
        const message = String((error && error.message) || error || "");
        if (/No archived order with id/i.test(message)) {
          return { ok: true, alreadyGone: true, removedId: id };
        }
        throw error;
      }
    },

    /* Req. delivery-date writer the dashboard's date chip calls. Was missing
       entirely (dashboard called backend.updateOrderDeliveryDate and always
       threw TypeError in backend mode); now persists via the updateDeliveryDate
       action in Code.gs, which creates the column on legacy sheets. Retries
       ride on gasRequest's transient handling. */
    updateOrderDeliveryDate: (orderId, date) =>
      gasRequest("updateDeliveryDate", { orderId, date }, true),
    updateDeliveryDate: (orderId, date) =>
      gasRequest("updateDeliveryDate", { orderId, date }, true),

    /* Payment-status writer for the dashboard's interactive PAYMENT pill.
       Sends the canonical paymentStatus key (Code.gs also accepts `status`);
       kept distinct from updateOrderStatus so payment and fulfilment never
       overwrite each other. */
    updateOrderPaymentStatus: (orderId, paymentStatus) =>
      gasRequest("updateOrderPaymentStatus", { orderId, paymentStatus }, true),
    updateOrderPayment: (orderId, paymentStatus) =>
      gasRequest("updateOrderPaymentStatus", { orderId, paymentStatus }, true),

    addProduct: (product, snapshot) => {
      const body = { product };
      if (snapshot && typeof snapshot === "object") body.snapshot = snapshot;
      return gasSyncRequest("addProduct", body, true);
    },
    updateProduct: (product, snapshot) => {
      const body = { product };
      if (snapshot && typeof snapshot === "object") body.snapshot = snapshot;
      return gasSyncRequest("updateProduct", body, true);
    },
    updateStock: (id, stock) => gasSyncRequest("updateStock", { id, stock }, true),

    /* Publishes a complete image data URL to the public product-image Drive
       folder and returns its stable HTTPS URL. Used only as a fallback when a
       browser cannot compress an uploaded photo below the inline cell cap. */
    hostImage: (image) =>
      gasRequest("hostImage", { image }, true, {
        timeoutMs: CONFIG.REQUEST_TIMEOUT_MS,
        proxyFirst: true,
      }),

    /* Explicit admin-only catalogue seed/sync helpers. With no argument the
       server uses its verified 50-row catalogue; supplied rows are validated
       server-side before any write. Never called automatically at boot. */
    seedProducts: (products) => {
      const payload = Array.isArray(products) ? { products } : {};
      return gasRequest("seedProducts", payload, true);
    },
    syncProducts: (products) => {
      const payload = Array.isArray(products) ? { products } : {};
      return gasRequest("syncProducts", payload, true);
    },

    /* Recycle-bin Permanent Delete: removes the product's row from the
       "Products" tab by Product ID. Idempotent like deleteOrder — a "No
       product with id" reply means the row is already gone (double-click,
       retried request, or an add that never reached Sheets), so it is
       treated as success and the local wipe stands. */
    deleteProduct: async (productId, snapshot) => {
      const id = String(productId === undefined || productId === null ? "" : productId).trim();
      if (!id) throw new Error("deleteProduct needs an id.");
      const body = { id: id };
      if (snapshot && typeof snapshot === "object") body.snapshot = snapshot;
      try {
        return await gasSyncRequest("deleteProduct", body, true);
      } catch (error) {
        if (/No product with id/i.test(String((error && error.message) || error || ""))) {
          return { ok: true, alreadyGone: true, deletedId: id };
        }
        throw error;
      }
    },

    /* Append-only server backup vault + persistence verification. Every
       catalogue mutation records a snapshot before touching the live row;
       verification re-reads the persisted Products row after each write. */
    recordProductBackup: (snapshot) =>
      gasSyncRequest("recordProductBackup", { snapshot }, true),
    listProductBackups: () => gasSyncRequest("listProductBackups", null, true),
    /* Explicit admin Permanent Delete from the Storage Vault: removes every
       snapshot for the product (or the requested snapshot), live Products rows
       and product tombstones server-side. Accepts a productId when no snapshot
       row is referenced (e.g. a recycle-bin permanent delete). */
    deleteProductBackup: async (snapshotId, productId, productTitle) => {
      const id = String(snapshotId === undefined || snapshotId === null ? "" : snapshotId).trim();
      const pid = String(productId === undefined || productId === null ? "" : productId).trim();
      if (!id && !pid) throw new Error("deleteProductBackup needs a snapshotId or productId.");
      const body = {};
      if (id) body.snapshotId = id;
      if (pid) body.productId = pid;
      if (productTitle) body.productTitle = String(productTitle);
      return gasSyncRequest("deleteProductBackup", body, true);
    },
    verifyProduct: (id) => gasSyncRequest("verifyProduct", { id }, true),
    restoreProductBackup: (snapshotId) =>
      gasSyncRequest("restoreProductBackup", { snapshotId }, true),
    /* Direct restore: atomically upserts the verified product payload into the
       live Products sheet and clears its tombstone. */
    restoreProduct: (product, snapshot) => {
      const body = { product };
      if (snapshot && typeof snapshot === "object") body.snapshot = snapshot;
      return gasSyncRequest("restoreProduct", body, true);
    },
  };

  /* Assigned before the catalogue store below, which captures this reference
     at load time (see the mayEdit() gate). */
  window.LureiBackend = gasBackend;

  /* ------------------------------------------------------------------ *
   * 1b-ii. Order delivery-status toggle helper (admin dashboard)
   *
   * Shared logic behind the PENDING / DELIVERED badge button:
   *  - nextStatusFor(): toggles "Pending" <-> "Delivered" (Title Case, which
   *    is what the Sheet's Status column stores).
   *  - applyStatusBadge(): repaints a .status-badge element immediately —
   *    Delivered gets the luxury green (#15803d bg, #ffffff text), Pending
   *    keeps the gold badge — with the smooth CSS transition from style.css.
   *  - syncOrderStatus(): POSTs { action: 'updateOrderStatus', orderId,
   *    status } to APPS_SCRIPT_URL so Google Sheets persists the change.
   * ------------------------------------------------------------------ */
  window.LureiOrderStatus = (() => {
    const endpoint = () => String(CONFIG.APPS_SCRIPT_URL || "").trim();

    const normalize = (status) =>
      String(status || "").trim().toLowerCase() === "delivered" ? "Delivered" : "Pending";

    const isDeliveredStatus = (status) => normalize(status) === "Delivered";

    const nextStatusFor = (current) => (isDeliveredStatus(current) ? "Pending" : "Delivered");

    const applyStatusBadge = (element, status) => {
      if (!element) return normalize(status);
      const next = normalize(status);
      const delivered = next === "Delivered";
      element.classList.toggle("delivered", delivered);
      element.classList.toggle("is-delivered", delivered);
      element.classList.toggle("pending", !delivered);
      if (element.hasAttribute("aria-pressed")) {
        element.setAttribute("aria-pressed", String(delivered));
      }
      element.innerHTML = delivered ? "Delivered &#10003;" : "Pending";
      return next;
    };

    const syncOrderStatus = (orderId, status) => {
      const next = normalize(status);
      if (!readAdminToken()) return Promise.reject(new Error("Admin sign-in required."));
      if (gasBackend && typeof gasBackend.updateOrderStatus === "function") {
        return gasBackend.updateOrderStatus(orderId, next);
      }
      if (!endpoint()) return Promise.reject(new Error("APPS_SCRIPT_URL not configured"));
      return gasRequest("updateOrderStatus", { orderId, status: next }, true);
    };

    return {
      endpoint: endpoint(),
      normalize,
      isDeliveredStatus,
      nextStatusFor,
      applyStatusBadge,
      syncOrderStatus,
    };
  })();

  /* ------------------------------------------------------------------ *
   * 1c. Live storefront editor + master catalogue store
   * ------------------------------------------------------------------ *
   * Formerly a standalone admin-editor.js, merged here so the project ships a single
   * script. It must stay ABOVE the boot sequence below: the boot reads
   * window.LureiCatalogue synchronously, and this block is what defines it.
   *
   * Exposes window.LureiCatalogue - the shared product list the storefront
   * renders from, plus the edit-mode overlay. Precedence, lowest to highest:
   *   built-in defaults -> Google Sheets (Code.gs) -> this store
   * so an admin edit is never overwritten by a catalogue refresh, and a
   * deleted product stays deleted across reloads via the `removed` list.
   * ------------------------------------------------------------------ */
(function () {
  "use strict";

  var MASTER_STORAGE_KEY = "lurei_products";
  var STORE_META_KEY = "lurei_products__meta";
  var STORE_CHUNK_PREFIX = "lurei_products__chunk_";
  var STORE_VERSION = 2;
  var STORE_CHUNK_BYTES = 256 * 1024;
  var EDIT_MODE_STORAGE_KEY = "lurei_admin_editing";
  var EDIT_SESSION_STORAGE_KEY = "lurei_admin_edit_active";
  /* The dashboard writes this literal key itself (see admin-dashboard.html);
     script.js treats it as one of the equal "admin intent" signals so the
     edit session can always be restored even after the query string or the
     referrer is lost. */
  var ADMIN_INTENT_SESSION_KEY = "is_admin_editing_mode";

  /* ------------------------------------------------------------------ *
   * Dual-storage + lifecycle keys
   *
   *   lurei_verified_products     — the permanent vault. Once a recovery
   *                                 sweep verifies owner products, they are
   *                                 locked in here and never overwritten,
   *                                 never cleared and never deleted: every
   *                                 later save path only MERGES INTO it, so
   *                                 an accidental wipe of the active
   *                                 catalogue keys can always be reversed.
   *   lurei_new_admin_products    — the dedicated registry for every piece
   *                                 added through the Admin Dashboard
   *                                 (Save & Exit editor). Each entry carries
   *                                 its exact `dateAdded` creation stamp.
   *   lurei_recycle_bin           — the delete workflow. store.remove()
   *                                 moves the full product record (every
   *                                 A-to-Z detail + photos + date) here with
   *                                 a `deletedAt` stamp instead of losing
   *                                 it, so the active catalogue stays clean
   *                                 while the record stays recoverable
   *                                 until it is purged permanently.
   * ------------------------------------------------------------------ */
  var VERIFIED_STORAGE_KEY = "lurei_verified_products";
  var ADMIN_NEW_STORAGE_KEY = "lurei_new_admin_products";
  var RECYCLE_BIN_STORAGE_KEY = "lurei_recycle_bin";
  /* Immutable backup vault + pending live-sync queue/status. Never pruned,
     cleared or rewritten by recovery, cleanup, reset or permanent delete. */
  var BACKUP_VAULT_STORAGE_KEY = "lurei_backup_vault";
  var SYNC_QUEUE_STORAGE_KEY = "lurei_catalogue_sync_queue";
  var SYNC_STATUS_STORAGE_KEY = "lurei_catalogue_sync_status";
  var BACKUP_SCHEMA_VERSION = "1";
  var QUARANTINE_LOG_KEY = "lurei_quarantine_log";
  var QUARANTINE_LOG_LIMIT = 80;

  /* A full-resolution phone photo is several megabytes of Base64 and would
     fill localStorage on its own. Every upload is therefore redrawn onto a
     canvas and encoded as HD WebP/JPEG, aiming for a ~30KB raw ceiling
     (~41k characters as a data URL) so an upload always fits a Google Sheets
     cell directly even if Drive image hosting is temporarily unavailable.
     Quality/resolution shrink gradually until that ceiling is met. */
  var MAX_IMAGE_EDGE = 1200;
  var ULTRA_LIGHT_IMAGE_EDGE = 640;
  var IMAGE_QUALITY = 0.8;
  var IMAGE_TARGET_MIN_BYTES = 18 * 1024;
  var IMAGE_TARGET_MAX_BYTES = 30 * 1024;
  var IMAGE_DATA_URL_SAFE_CHARS = 42100;
  /* Hard ceiling accepted by the live backend (2M chars) with a safety
     margin. When the browser's canvas encoder cannot get a photo under the
     inline Sheets limit, the image is uploaded to Drive instead; a complete
     data URL up to this ceiling can still be queued and hosted during sync. */
  var IMAGE_DATA_URL_UPLOAD_MAX_CHARS = 2000000;
  var IMAGE_MIN_QUALITY = 0.45;
  var IMAGE_ULTRA_QUALITY = 0.35;

  /* Legacy export retained for callers that still read maxBytes. Storage is
     now chunked, so there is no single-string ceiling to enforce. */
  var MAX_UPLOAD_BYTES = STORE_CHUNK_BYTES;

  var CATEGORIES = [
    { value: "earrings", label: "Earrings" },
    { value: "rings", label: "Rings" },
    { value: "necklaces", label: "Necklaces" },
    { value: "bracelets", label: "Bracelets" },
    { value: "watches", label: "Watches" },
  ];

  /* Explicitly created custom categories: UPPERCASE keys the owner typed in
     the Add Product modal combo (e.g. "DRESSES"), persisted so their tabs
     return on reload. Tabs are rendered from this registry only — product
     data is never scanned, so type variants (necklace/ring/watch) can never
     spawn duplicate buttons. */
  var CREATED_CATEGORIES_KEY = "lurei_created_categories";

  var readCreatedCategories = function () {
    try {
      var parsed = JSON.parse(localStorage.getItem(CREATED_CATEGORIES_KEY) || "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(function (key) {
        return typeof key === "string" && key.trim() !== "";
      });
    } catch (error) {
      return [];
    }
  };

  var persistCreatedCategory = function (key) {
    try {
      var stored = readCreatedCategories();
      if (stored.indexOf(key) === -1) {
        stored.push(key);
        localStorage.setItem(CREATED_CATEGORIES_KEY, JSON.stringify(stored));
      }
    } catch (error) {}
  };

  /* Fixed-tab lookup: exact values plus singular/plural variants, so typing
     "Ring" or "WATCHES" lands on the existing tab instead of a duplicate. */
  var STATIC_CATEGORY_VALUES = ["earrings", "rings", "necklaces", "bracelets", "watches"];
  var STATIC_CATEGORY_ALIASES = {
    earring: "earrings",
    necklace: "necklaces",
    ring: "rings",
    bracelet: "bracelets",
    bangle: "bracelets",
    bangles: "bracelets",
    watch: "watches",
  };

  /* Resolves combo text to a stored type value. Fixed (incl. variants) ->
     the fixed slug, never new. Anything else -> UPPERCASE key, registered on
     first use. Returns { value, isNew }. */
  var resolveCategoryValue = function (text) {
    var raw = String(text || "").trim();
    if (!raw) return { value: "", isNew: false };
    var lower = raw.toLowerCase();
    if (STATIC_CATEGORY_VALUES.indexOf(lower) !== -1) return { value: lower, isNew: false };
    if (STATIC_CATEGORY_ALIASES[lower]) return { value: STATIC_CATEGORY_ALIASES[lower], isNew: false };
    var key = raw.toUpperCase();
    var existed = readCreatedCategories().indexOf(key) !== -1;
    if (!existed) persistCreatedCategory(key);
    return { value: key, isNew: !existed };
  };

  /* Suggestion list for the modal combo: fixed labels plus created customs.
     live in the edit-mode scope below, which owns its own escapeHTML. */
  var categorySuggestionLabels = function () {
    var labels = CATEGORIES.map(function (option) {
      return option.label;
    });
    readCreatedCategories().forEach(function (key) {
      labels.push(key);
    });
    return labels;
  };

  /* ------------------------------------------------------------------ *
   * Edit-mode session flag
   * ------------------------------------------------------------------ */

  var readFlag = function (key) {
    try {
      return localStorage.getItem(key);
    } catch (error) {
      return null;
    }
  };

  var writeFlag = function (key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  };

  var readSessionFlag = function (key) {
    try {
      return sessionStorage.getItem(key);
    } catch (error) {
      return null;
    }
  };

  var writeSessionFlag = function (key, value) {
    try {
      sessionStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  };

  var removeSessionFlag = function (key) {
    try {
      sessionStorage.removeItem(key);
    } catch (error) {
      /* private mode: there is nothing to clear */
    }
  };

  var isEditModeRequested = function () {
    return readFlag(EDIT_MODE_STORAGE_KEY) === "true";
  };

  var isEditSessionActive = function () {
    return readSessionFlag(EDIT_SESSION_STORAGE_KEY) === "true";
  };

  /* The dashboard's literal hand-off flag. Equal in authority to the URL
     parameter: if EITHER is present this tab is an admin edit session. */
  var isEditIntentActive = function () {
    return readSessionFlag(ADMIN_INTENT_SESSION_KEY) === "true";
  };

  var enterEditMode = function () {
    /* The localStorage flag survives a reload; both sessionStorage flags are
       tab-scoped fallbacks that let collections.html restore editMode=true
       even after a redirect strips the query string. The dashboard writes
       ADMIN_INTENT_SESSION_KEY itself before navigating; writing it here too
       keeps a refresh (or EXIT round-trip) from ever losing the intent. */
    var persisted = writeFlag(EDIT_MODE_STORAGE_KEY, "true");
    writeSessionFlag(EDIT_SESSION_STORAGE_KEY, "true");
    writeSessionFlag(ADMIN_INTENT_SESSION_KEY, "true");
    return persisted || isEditSessionActive();
  };

  var exitEditMode = function () {
    try {
      localStorage.removeItem(EDIT_MODE_STORAGE_KEY);
    } catch (error) {
      /* private mode: the query string still ends the session on reload */
    }
    removeSessionFlag(EDIT_SESSION_STORAGE_KEY);
    removeSessionFlag(ADMIN_INTENT_SESSION_KEY);
  };

  /* Once Supabase is configured the flag alone is not authority enough —
     an unauthenticated visitor could add ?editMode=true to their own URL.
     An admin session is then required. */
  var backend = window.LureiBackend || null;
  var backendLive = !!(backend && typeof backend.isConfigured === "function" && backend.isConfigured());

  var mayEdit = function () {
    if (!backendLive) return true;
    return typeof backend.getSession === "function" && !!backend.getSession();
  };

  var shouldEdit = function () {
    if (!isEditModeRequested()) return false;
    if (mayEdit()) return true;
    exitEditMode();
    return false;
  };

  /* ------------------------------------------------------------------ *
   * Master catalogue store
   * ------------------------------------------------------------------ */

  /* The built-in catalogue the storefront boots with. script.js hands this
     over via setDefaults() so ids, lookup and "current catalogue" all agree
     with what is actually rendered on screen. */
  var defaults = [];

  var isPlainProduct = function (value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  };

  var toNumber = function (value) {
    if (value === null || value === undefined || value === "") return null;
    var parsed = typeof value === "number" ? value : Number(String(value).replace(/[^0-9.-]/g, ""));
    return isFinite(parsed) ? parsed : null;
  };

  /* The catalogue's price buckets. Adding a product without one would hide
     it from every price filter, so the bucket is always derived from the
     price the admin typed. Mirrors the ranges already in the dataset. */
  var priceBucketFor = function (price) {
    var value = toNumber(price);
    if (value === null) return "under-30";
    if (value <= 30) return "under-30";
    if (value <= 50) return "under-50";
    if (value <= 100) return "under-100";
    return "under-150";
  };

  /* Stock is a whole number of pieces, or null when nobody has counted the
     shelf yet. A 0 is a real count that means "ample stock available" — it is
     deliberately NOT a sold-out signal, so nothing below may infer the flag
     from it. The parse is strict so toNumber()-style stripping cannot turn
     "n/a" or "three" into a count at all. */
  var stockFor = function (value) {
    var num = null;

    if (typeof value === "number") {
      num = isFinite(value) ? value : null;
    } else if (typeof value === "string") {
      var trimmed = value.trim();
      if (/^\d+(\.\d+)?$/.test(trimmed)) num = Number(trimmed);
    }

    if (num === null) return null;
    var whole = Math.floor(num);
    return whole > 0 ? whole : 0;
  };

  /* Storage timestamp normaliser: "when exactly was this stored/created?"
     Accepts the ISO strings and epoch millis the store writes, or any other
     parseable date; returns an exact ISO-8601 string or null. A null result
     is displayed as absent (never zeroed into 1970). */
  var normalizeDateAdded = function (value) {
    var parsed = null;
    if (value instanceof Date) {
      parsed = isNaN(value.getTime()) ? null : value;
    } else if (typeof value === "number" && isFinite(value)) {
      parsed = new Date(value);
    } else if (typeof value === "string" && value.trim()) {
      var trimmed = value.trim();
      if (/^\d{10,13}$/.test(trimmed)) {
        parsed = new Date(Number(trimmed));
      } else {
        var attempt = new Date(trimmed);
        parsed = isNaN(attempt.getTime()) ? null : attempt;
      }
    }
    if (parsed instanceof Date && !isNaN(parsed.getTime())) {
      /* epoch millis overflow guard: a year before 2000 is not a real stamp */
      return parsed.getTime() < 946684800000 ? null : parsed.toISOString();
    }
    return null;
  };

  /* An older build wrote product images under assets/images/products/, a folder
   * that never existed on disk, so every one of those cards 404'd and fell back
   * to its placeholder. Such a value is provably dead: drop it and layer() lets
   * the corrected built-in path take over. Only that folder is cleared - admin
   * uploads (base64) and remote URLs are kept, and the rest of the stored entry
   * survives, because discarding it would also lose price/stock edits. */
  var DEAD_IMAGE_FOLDER = "assets/images/products/";

  /* Product photos live in exactly one folder. A second folder used to hold part
   * of the catalogue, so an admin editing the catalogue could point a card at a
   * sibling path that does not ship alongside the page. */
  var CANONICAL_IMAGE_FOLDER = "assets/products/";
  var REMOTE_IMAGE = /^(https?:|data:|\/\/)/i;

  /* A Base64 data URL is only trusted when it is plausibly COMPLETE: the
     encoded bytes still form a closed JPEG/PNG/WebP/GIF/BMP/SVG file, or at
     minimum use valid Base64 padding for an unknown image type. A value cut
     mid-stream — the classic artifact of the Google Sheets cell limit — fails
     this rule and is dropped ("") instead of becoming broken-image poison
     that makes every affected product render the same shared fallback photo.
     Unpadded but structurally valid Base64 from browsers or older exports is
     accepted too (length % 4 is 2 or 3); only a remainder of 1 is invalid. */
  var imageBytesMatchAscii = function (bytes, offset, text) {
    if (!bytes || offset < 0 || offset + text.length > bytes.length) return false;
    for (var i = 0; i < text.length; i++) {
      if (bytes[offset + i] !== text.charCodeAt(i)) return false;
    }
    return true;
  };

  var decodeBase64Bytes = function (payload) {
    try {
      if (typeof atob !== "function") return null;
      var binary = atob(payload);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch (error) {
      return null;
    }
  };

  var looksLikeCompleteImageBytes = function (bytes, payload) {
    if (!bytes || bytes.length < 12) return false;

    /* JPEG: SOI marker at the start, EOI marker at the tail. */
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      var jpegTailStart = Math.max(2, bytes.length - 64);
      for (var j = bytes.length - 2; j >= jpegTailStart; j--) {
        if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) return true;
      }
      return false;
    }

    /* PNG: signature + an IEND chunk near the end. */
    if (bytes[0] === 0x89 && imageBytesMatchAscii(bytes, 1, "PNG")) {
      if (bytes.length < 33) return false;
      var pngTailStart = Math.max(8, bytes.length - 32);
      for (var p = pngTailStart; p <= bytes.length - 4; p++) {
        if (imageBytesMatchAscii(bytes, p, "IEND")) return true;
      }
      return false;
    }

    /* WebP: RIFF container whose declared length matches the decoded data.
       A truncated WebP (or a cut Base64 cell) declares far more bytes than
       were actually decoded, so it is rejected here. */
    if (
      imageBytesMatchAscii(bytes, 0, "RIFF") &&
      imageBytesMatchAscii(bytes, 8, "WEBP")
    ) {
      var declared =
        (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
      if (declared < 4) return false;
      var expected = declared + 8;
      return bytes.length >= expected && bytes.length - expected <= 4;
    }

    /* GIF: header + trailer byte (0x3B), allowing a little trailing pad. */
    if (imageBytesMatchAscii(bytes, 0, "GIF8")) {
      var gifStart = Math.max(0, bytes.length - 8);
      for (var g = bytes.length - 1; g >= gifStart; g--) {
        if (bytes[g] === 0x3b) return true;
      }
      return false;
    }

    /* BMP: "BM" + declared file size. */
    if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
      var bmpSize =
        (bytes[2] | (bytes[3] << 8) | (bytes[4] << 16) | (bytes[5] << 24)) >>> 0;
      return bmpSize >= 26 && bytes.length >= bmpSize;
    }

    /* SVG stored as Base64: XML must close its root. */
    try {
      var head = String.fromCharCode.apply(
        null,
        bytes.subarray(0, Math.min(bytes.length, 512))
      );
      if (/<svg[\s>]/i.test(head)) {
        var tail = String.fromCharCode.apply(
          null,
          bytes.subarray(Math.max(0, bytes.length - 512))
        );
        return /<\/svg\s*>/i.test(tail);
      }
    } catch (error) {}

    /* Unknown image encoding: only a fully padded, plausible payload passes. */
    return bytes.length >= 16 && payload.length % 4 === 0;
  };

  var isValidImageDataUrl = function (value) {
    if (typeof value !== "string") return false;
    var trimmed = value.trim();
    var match = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(
      trimmed
    );
    if (!match) return false;
    var payload = match[1];
    if (payload.length < 64) return false;
    if (payload.length % 4 === 1) return false;
    if (payload.indexOf("=") !== -1 && payload.length % 4 !== 0) return false;

    /* Absent padding is legal; normalise it only for decoding. */
    var padded = payload;
    if (padded.length % 4 === 2) padded += "==";
    else if (padded.length % 4 === 3) padded += "=";

    var bytes = decodeBase64Bytes(padded);
    if (!bytes) {
      /* No atob (very old engine/sandbox): fall back to the padding/structure
         invariant rather than rejecting a potentially healthy upload. */
      return typeof atob !== "function" && payload.length >= 64;
    }
    return looksLikeCompleteImageBytes(bytes, payload);
  };

  var SAFE_REMOTE_IMAGE_PATTERN =
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?(?:[\/?#][^\s"'<>]*)?$/i;

  var sanitizeImage = function (value) {
    if (typeof value !== "string") return "";
    var text = value.trim();
    if (!text) return "";
    /* Canonical verified catalogue paths stay locked; admin-uploaded Base64
       photos (complete, validated payloads) and plain HTTPS image URLs are
       accepted for admin-created products. Dead/unknown local paths and
       inline scripts are always rejected. */
    var canonical = canonicalVerifiedImage(text);
    if (canonical) return canonical;
    if (isValidImageDataUrl(text)) {
      return text.length <= 2 * 1024 * 1024 ? text : "";
    }
    if (text.length <= 2048 && SAFE_REMOTE_IMAGE_PATTERN.test(text)) return text;
    return "";
  };

  /* A product may carry several photos now. Every entry must resolve to the
     canonical verified product image; duplicates collapse. */
  var sanitizeImages = function (value) {
    if (!Array.isArray(value)) return [];
    var out = [];
    value.forEach(function (item) {
      var src = sanitizeImage(item);
      if (src && out.indexOf(src) === -1) out.push(src);
    });
    return out;
  };

  var sanitizeCataloguePrice = function (value) {
    if (value === null || value === undefined || value === "") return null;
    var num = toNumber(value);
    if (num === null || !isFinite(num) || num <= 0 || num > MAX_CATALOGUE_PRICE) {
      return null;
    }
    return Math.round(num * 100) / 100;
  };

  /* Returns a number, null (not tallied) or false for an explicit invalid
     value so sanitize() can reject the whole record. */
  var sanitizeCatalogueStock = function (value) {
    if (value === null || value === undefined || value === "") return null;
    var num = null;
    if (typeof value === "number") {
      num = isFinite(value) ? value : null;
    } else if (typeof value === "string") {
      var trimmed = value.trim();
      if (/^\d+$/.test(trimmed)) num = Number(trimmed);
    }
    if (num === null || !isFinite(num) || Math.floor(num) !== num) return false;
    if (num < 0 || num > MAX_CATALOGUE_STOCK) return false;
    return num;
  };

  var CLIENT_STATIC_TYPES = {
    earring: true, earrings: true, ring: true, rings: true,
    necklace: true, necklaces: true, bracelet: true, bracelets: true,
    watch: true, watches: true,
  };
  var isAllowedClientProductType = function (value) {
    var text = String(value === null || value === undefined ? "" : value).trim();
    if (!text) return false;
    if (CLIENT_STATIC_TYPES[text.toLowerCase()]) return true;
    return /^[A-Z0-9][A-Z0-9 _-]{1,39}$/.test(text);
  };
  var isAllowedClientProductCategory = function (value, typeText) {
    var text = String(value === null || value === undefined ? "" : value).trim();
    if (!text) return true;
    var key = text.toLowerCase();
    if (["under-30", "under-50", "under-100", "under-150"].indexOf(key) !== -1) return true;
    if (typeText && key === String(typeText).trim().toLowerCase()) return true;
    return isAllowedClientProductType(text);
  };

  var sanitize = function (raw) {
    if (!isPlainProduct(raw)) return null;
    /* Verified rows stay locked to the canonical allowlist. Admin-created
       products (integer id > 52) are validated by schema instead, so their
       title/copy/photos/edits survive locally and across server sync. */
    var identity = resolveProductIdentity(raw);
    if (!identity) return null;
    var verified = identity.verified;

    var stock = sanitizeCatalogueStock(raw.stock);
    if (stock === false) return null;

    if (identity.kind === "admin") {
      var adminTitle = typeof raw.title === "string" ? raw.title.trim() : "";
      if (!adminTitle || adminTitle.length > 200) return null;
      var adminPrice = sanitizeCataloguePrice(raw.price);
      if (adminPrice === null) return null;
      var adminType = String(raw.type || raw.category || "").trim();
      if (!isAllowedClientProductType(adminType)) return null;
      var adminCategory = String(raw.category || "").trim() || adminType;
      if (!isAllowedClientProductCategory(adminCategory, adminType)) return null;
      var adminGallery = [];
      var rawGallery = Array.isArray(raw.images)
        ? raw.images
        : typeof raw.images === "string"
          ? raw.images.split(/\s*\|\s*/)
          : [];
      rawGallery.forEach(function (item) {
        var src = sanitizeImage(item);
        if (src && adminGallery.indexOf(src) === -1) adminGallery.push(src);
      });
      var adminImage = sanitizeImage(raw.image);
      if (adminImage && adminGallery.indexOf(adminImage) === -1) adminGallery.unshift(adminImage);
      if (!adminImage) adminImage = adminGallery[0] || "";
      if (adminImage && adminGallery.indexOf(adminImage) === -1) adminGallery.unshift(adminImage);
      return {
        id: identity.id,
        title: adminTitle,
        price: adminPrice,
        category: adminCategory,
        type: adminType,
        image: adminImage,
        images: adminGallery.length ? adminGallery : adminImage ? [adminImage] : [],
        description: typeof raw.description === "string" ? raw.description.trim() : "",
        badge: raw.badge ? String(raw.badge).trim() : "",
        stock: stock,
        outOfStock: raw.outOfStock === true,
        dateAdded: normalizeDateAdded(raw.dateAdded),
      };
    }

    var priceSource =
      raw.price !== undefined && raw.price !== null && raw.price !== ""
        ? raw.price
        : verified.price;
    var price = sanitizeCataloguePrice(priceSource);
    if (price === null) return null;

    /* Identity and copy are locked to the verified allowlist row; only the
       operational metadata below may be edited by an admin. */
    var product = {
      id: verified.id,
      title: verified.title,
      price: price,
      category: verified.category,
      type: verified.type,
      image: verified.image,
      images: [verified.image],
      description: verified.description,
      badge: raw.badge ? String(raw.badge).trim() : "",
      stock: stock,
      /* The count and the flag are independent. A count of 0 means "ample /
         untallied" and must never be laundered into a sold-out state here. */
      outOfStock: raw.outOfStock === true,
      dateAdded: normalizeDateAdded(raw.dateAdded),
    };
    return product;
  };

  var isUsable = function (product) {
    return (
      !!product &&
      !!product.title &&
      product.price !== null &&
      product.price > 0 &&
      product.price <= MAX_CATALOGUE_PRICE &&
      isAddressableProductId(product.id)
    );
  };

  var productIdKey = function (value) {
    return value === null || value === undefined ? "" : String(value);
  };

  /* Purged-title registry covers both dummy/test rows and permanent deletes.
     Dummy entries block a title everywhere; permanent-delete entries block the
     id everywhere and the title on external sources (Sheets/defaults) so an
     offline Sheets delete failure can never resurrect the piece, while an
     owner remains free to publish a brand-new piece with that name later. */
  var makePurgeState = function () {
    var state = {
      ids: {},
      titles: {},
      dummyTitles: {},
      removedIds: {},
      binIds: {},
      binTitles: {},
    };
    readPurgeRegistry().forEach(function (entry) {
      var id = productIdKey(entry.id);
      var titleKey = normalizeTitle(entry.title);
      if (id) state.ids[id] = true;
      if (titleKey) {
        state.titles[titleKey] = true;
        if (entry.reason !== "permanent-delete") state.dummyTitles[titleKey] = true;
      }
    });
    return state;
  };

  var makeBlockState = function (removedList) {
    var state = makePurgeState();
    state.removedIds = {};
    state.binIds = {};
    state.binTitles = {};
    (Array.isArray(removedList) ? removedList : []).forEach(function (id) {
      var key = productIdKey(id);
      if (key) state.removedIds[key] = true;
    });
    readRecycleBin().forEach(function (entry) {
      var id = productIdKey(entry.id);
      if (id) state.binIds[id] = true;
      var titleKey = normalizeTitle(
        entry.product && (entry.product.title || entry.product.name)
      );
      if (titleKey) state.binTitles[titleKey] = true;
    });
    return state;
  };

  var blockReasonForProduct = function (product, state, options) {
    if (!isPlainProduct(product)) return "malformed product record";
    var opts = options || {};
    var id = productIdKey(product.id);
    var titleKey = normalizeTitle(product.title || product.name);

    var dummyReason = dummyReasonFor(product);
    if (dummyReason) return dummyReason;

    if (id && state.removedIds && state.removedIds[id]) {
      return "tombstoned id " + id;
    }
    if (id && state.ids[id]) return "permanently purged id " + id;
    if (titleKey && opts.matchPurgeTitle !== false) {
      if (state.dummyTitles[titleKey]) return "purged dummy title";
      if (state.titles[titleKey]) return "permanently purged title";
    }
    if (id && state.binIds[id]) return "in recycle bin (id " + id + ")";
    if (opts.matchBinTitle && titleKey && state.binTitles[titleKey]) {
      return "in recycle bin (title)";
    }
    return "";
  };

  var filterStoredProducts = function (rawProducts, removedList) {
    if (!Array.isArray(rawProducts)) return [];
    var blockState = makeBlockState(removedList);
    return rawProducts
      .filter(isPlainProduct)
      .map(sanitize)
      .filter(Boolean)
      .filter(isUsable)
      .filter(function (product) {
        return !blockReasonForProduct(product, blockState, {
          matchPurgeTitle: false,
          matchBinTitle: false,
        });
      });
  };

  /* ------------------------------------------------------------------ *
   * Chunked catalogue persistence
   * ------------------------------------------------------------------ *
   * A single JSON string collapses as soon as the catalogue grows past a
   * handful of Base64 photos. The store is therefore split into small,
   * independently written chunks behind one tiny metadata record. A failed
   * chunk write can never corrupt the previously committed generation, and
   * an IndexedDB mirror carries the full payload when localStorage quota is
   * exhausted (1000+ products with images comfortably exceed the ~5MB limit).
   * ------------------------------------------------------------------ */

  var transientStore = null;
  var cachedLocalEnvelope = null;

  /* Malformed cache values are never allowed to throw through a read path.
     They are logged to a bounded quarantine audit trail and the corrupt key
     is removed so every subsequent load starts clean. */
  var recordQuarantine = function (key, reason, detail) {
    if (!key) return;
    try {
      var log = [];
      try {
        var rawLog = localStorage.getItem(QUARANTINE_LOG_KEY);
        var parsedLog = rawLog ? JSON.parse(rawLog) : [];
        if (Array.isArray(parsedLog)) log = parsedLog;
      } catch (logError) {
        log = [];
      }
      log.push({
        key: String(key),
        reason: String(reason || "invalid stored payload"),
        detail: String(detail || "").slice(0, 120),
        at: new Date().toISOString(),
      });
      if (log.length > QUARANTINE_LOG_LIMIT) {
        log = log.slice(log.length - QUARANTINE_LOG_LIMIT);
      }
      localStorage.setItem(QUARANTINE_LOG_KEY, JSON.stringify(log));
    } catch (error) {}
  };

  var quarantineStoredKey = function (key, reason, detail) {
    if (!key) return false;
    if (key === QUARANTINE_LOG_KEY || key === "lurei_catalog_purity_guard") return false;
    var existed = false;
    try {
      existed = localStorage.getItem(key) !== null;
      if (existed) localStorage.removeItem(key);
    } catch (error) {}
    recordQuarantine(key, reason, detail);
    return existed;
  };

  var parseStoredJSON = function (value, fallback, key) {
    if (value === null || value === undefined) return fallback;
    try {
      return JSON.parse(value);
    } catch (error) {
      if (key) quarantineStoredKey(key, "malformed JSON", error && error.message);
      return fallback;
    }
  };

  /* Any catalogue wrapper shape ({ products: [...] }, { version: 2, products },
     or a bare array) unwraps to its product-row array. Returns null when the
     value is neither shape. */
  var unwrapProductRows = function (parsed) {
    if (Array.isArray(parsed)) return parsed;
    if (isPlainProduct(parsed) && Array.isArray(parsed.products)) return parsed.products;
    return null;
  };

  var normalizeRemovedList = function (value) {
    if (!Array.isArray(value)) return [];
    var seen = {};
    var out = [];
    value.forEach(function (entry) {
      if (entry === null || entry === undefined) return;
      var key = String(entry).trim();
      if (!key || seen[key]) return;
      seen[key] = true;
      out.push(key);
    });
    return out;
  };

  var readStoreMeta = function () {
    var raw = readFlag(STORE_META_KEY);
    if (raw === null || raw === undefined || raw === "") return null;
    var meta = parseStoredJSON(raw, null, STORE_META_KEY);
    if (meta === null) return null;
    if (!isPlainProduct(meta) || meta.chunked !== true || !meta.generation) {
      quarantineStoredKey(STORE_META_KEY, "invalid store metadata");
      return null;
    }
    var count = Number(meta.chunkCount);
    if (!isFinite(count) || count < 0 || Math.floor(count) !== count) {
      quarantineStoredKey(STORE_META_KEY, "invalid chunk count");
      return null;
    }
    var version = Number(meta.version);
    if (meta.version !== undefined && meta.version !== null) {
      if (!isFinite(version) || version < 1) {
        quarantineStoredKey(STORE_META_KEY, "invalid store version");
        return null;
      }
    }
    return meta;
  };

  var chunkKeyFor = function (generation, index) {
    return STORE_CHUNK_PREFIX + String(generation) + "__" + String(index);
  };

  var readChunkedPayload = function (meta) {
    var count = Math.floor(Number(meta.chunkCount) || 0);
    var products = [];

    for (var index = 0; index < count; index++) {
      var key = chunkKeyFor(meta.generation, index);
      var raw = readFlag(key);
      if (raw === null) {
        quarantineStoredKey(STORE_META_KEY, "missing catalogue chunk");
        return null;
      }

      var parsedChunk = parseStoredJSON(raw, null, key);
      if (parsedChunk === null) {
        quarantineStoredKey(STORE_META_KEY, "corrupt catalogue chunk");
        return null;
      }
      var chunk = unwrapProductRows(parsedChunk);
      if (!chunk) {
        quarantineStoredKey(key, "invalid catalogue chunk shape");
        quarantineStoredKey(STORE_META_KEY, "invalid catalogue chunk shape");
        return null;
      }
      products = products.concat(chunk);
    }

    /* A meta that promises more products than its chunks delivered is a
       partial write. Refuse it rather than serving a truncated catalogue as
       if it were complete; the caller falls back to the last full mirror. */
    if (meta.productCount !== undefined && meta.productCount !== null) {
      var promised = Number(meta.productCount);
      if (!isFinite(promised) || promised < 0 || products.length !== promised) {
        quarantineStoredKey(STORE_META_KEY, "chunk count mismatch");
        return null;
      }
    }

    return {
      version: STORE_VERSION,
      products: products,
      removed: normalizeRemovedList(meta.removed),
    };
  };

  var readLocalEnvelope = function () {
    var meta = readStoreMeta();
    if (meta) {
      var updatedAt = Number(meta.updatedAt) || 0;
      if (
        cachedLocalEnvelope &&
        cachedLocalEnvelope.generation === meta.generation &&
        cachedLocalEnvelope.updatedAt === updatedAt
      ) {
        return cachedLocalEnvelope;
      }

      var chunked = readChunkedPayload(meta);
      if (chunked) {
        cachedLocalEnvelope = {
          payload: chunked,
          updatedAt: updatedAt,
          generation: meta.generation,
        };
        return cachedLocalEnvelope;
      }
    }

    /* One-time migration path: an older build wrote the whole store (or a
       bare product array) under a single key. It stays readable until the
       first chunked save replaces it. */
    var masterRaw = readFlag(MASTER_STORAGE_KEY);
    var masterPayload = null;
    if (masterRaw !== null && masterRaw !== undefined && masterRaw !== "") {
      var parsedMaster = parseStoredJSON(masterRaw, null, MASTER_STORAGE_KEY);
      if (parsedMaster !== null) {
        if (unwrapProductRows(parsedMaster)) {
          masterPayload = parsedMaster;
        } else {
          quarantineStoredKey(MASTER_STORAGE_KEY, "invalid catalogue wrapper");
        }
      }
    }
    return {
      payload: masterPayload,
      updatedAt: 0,
    };
  };

  var readEnvelope = function () {
    var local = readLocalEnvelope();
    if (transientStore && transientStore.updatedAt > local.updatedAt) {
      return transientStore;
    }
    return local;
  };

  var isMasterStorageKey = function (key) {
    if (key === null || key === undefined) return true;
    return (
      key === MASTER_STORAGE_KEY ||
      key === STORE_META_KEY ||
      key.indexOf(STORE_CHUNK_PREFIX) === 0
    );
  };

  var readStore = function () {
    var parsed = readEnvelope().payload;

    /* Tolerate a bare array from an earlier build. */
    if (Array.isArray(parsed)) {
      return {
        version: 1,
        products: filterStoredProducts(parsed, []),
        removed: [],
      };
    }

    if (!isPlainProduct(parsed)) return { version: 1, products: [], removed: [] };

    var rows = Array.isArray(parsed.products) ? parsed.products : [];
    var removed = normalizeRemovedList(parsed.removed);

    return {
      version: 1,
      products: filterStoredProducts(rows, removed),
      removed: removed,
    };
  };

  /* Cart/wishlist rows are pruned against the same allowlist and purge/bin
     state as the catalogue, so a deleted or unverified item can never linger
     in a shopper's bag or saved list. Only line metadata (quantity) survives;
     title/image/price fall back to the verified canonical record. */
  var sanitizeShopperItem = function (item, blockState) {
    if (!isPlainProduct(item)) return null;
    if (!isAddressableProductId(item.id)) return null;
    var verified = verifiedRowById(item.id);
    var price = sanitizeCataloguePrice(item.price);
    var state = blockState || makeBlockState(readStore().removed);
    var probe;
    if (verified) {
      if (price === null) price = verified.price;
      probe = {
        id: verified.id,
        title: verified.title,
        price: price,
        category: verified.category,
        type: verified.type,
        image: verified.image,
        images: [verified.image],
        description: verified.description,
      };
    } else {
      var stored = null;
      readStore().products.some(function (product) {
        if (String(product.id) === String(item.id).trim()) {
          stored = product;
          return true;
        }
        return false;
      });
      var adminProduct = sanitize(stored || item);
      if (!adminProduct || String(adminProduct.id) !== String(item.id).trim()) return null;
      if (price === null) price = adminProduct.price;
      probe = adminProduct;
    }
    if (dummyReasonFor(probe)) return null;
    if (
      blockReasonForProduct(probe, state, {
        matchPurgeTitle: true,
        matchBinTitle: true,
      })
    ) {
      return null;
    }
    var out = Object.assign({}, item, {
      id: String(probe.id),
      title: probe.title,
      image: probe.image,
      price: price,
    });
    if (Object.prototype.hasOwnProperty.call(item, "quantity")) {
      var qty = Number(item.quantity);
      out.quantity = isFinite(qty) && qty > 0 ? Math.floor(qty) : 1;
    }
    return out;
  };

  var buildChunks = function (products) {
    var chunks = [];
    var current = [];
    var bytes = 2;

    (Array.isArray(products) ? products : []).forEach(function (product) {
      var size = 0;
      try {
        size = JSON.stringify(product).length + 1;
      } catch (error) {
        size = 1024;
      }

      if (current.length && bytes + size > STORE_CHUNK_BYTES) {
        chunks.push(current);
        current = [];
        bytes = 2;
      }

      current.push(product);
      bytes += size;
    });

    if (current.length || !chunks.length) chunks.push(current);
    return chunks;
  };

  var cleanupChunkGenerations = function (activeGeneration, previousGeneration) {
    try {
      var now = Date.now();
      var graceMs = 10 * 60 * 1000;
      var stale = [];

      for (var index = 0; index < localStorage.length; index++) {
        var key = localStorage.key(index);
        if (!key || key.indexOf(STORE_CHUNK_PREFIX) !== 0) continue;

        var rest = key.slice(STORE_CHUNK_PREFIX.length);
        var generation = rest.split("__")[0];
        if (generation === String(activeGeneration)) continue;

        var stamp = Number(String(generation).split("_")[0]) || 0;
        if (generation === String(previousGeneration) || (stamp && now - stamp > graceMs)) {
          stale.push(key);
        }
      }

      stale.forEach(function (key) {
        try {
          localStorage.removeItem(key);
        } catch (error) {}
      });
    } catch (error) {
      /* Storage enumeration is best-effort; stale chunks are harmless. */
    }
  };

  var lastWriteStamp = 0;
  var nextWriteStamp = function () {
    var now = Date.now();
    if (now <= lastWriteStamp) now = lastWriteStamp + 1;
    lastWriteStamp = now;
    return now;
  };

  var persistLocal = function (payload, updatedAt) {
    var products = Array.isArray(payload.products) ? payload.products : [];
    var removed = Array.isArray(payload.removed) ? payload.removed : [];
    var chunks = buildChunks(products);
    var generation = String(updatedAt) + "_" + Math.random().toString(36).slice(2, 8);
    var meta = {
      version: STORE_VERSION,
      chunked: true,
      generation: generation,
      chunkCount: chunks.length,
      productCount: products.length,
      removed: removed,
      updatedAt: updatedAt,
    };
    var written = [];
    var saved = false;
    var previousMeta = readStoreMeta();

    if (updatedAt > lastWriteStamp) lastWriteStamp = updatedAt;

    try {
      for (var index = 0; index < chunks.length; index++) {
        var key = chunkKeyFor(generation, index);
        localStorage.setItem(key, JSON.stringify(chunks[index]));
        written.push(key);
      }

      localStorage.setItem(STORE_META_KEY, JSON.stringify(meta));
      saved = true;
      cachedLocalEnvelope = {
        payload: payload,
        updatedAt: updatedAt,
        generation: generation,
      };

      cleanupChunkGenerations(generation, previousMeta && previousMeta.generation);

      /* Mirror the whole authoritative payload onto the primary
         lurei_products key as well, so the master inventory is always
         readable from a single key even when the chunk metadata is
         damaged. Best-effort: if the payload outgrows the remaining
         quota, the stale key is cleared rather than left behind as a
         fallback that could serve an outdated catalogue. */
      try {
        localStorage.setItem(MASTER_STORAGE_KEY, JSON.stringify(payload));
      } catch (mirrorError) {
        try {
          localStorage.removeItem(MASTER_STORAGE_KEY);
        } catch (error) {}
      }
    } catch (error) {
      /* Quota/private-mode failure: undo this half-written generation so the
         previous committed generation remains readable. */
      written.forEach(function (key) {
        try {
          localStorage.removeItem(key);
        } catch (removeError) {}
      });
    }

    /* Keep the newest payload available to this tab even when localStorage
       refused it; IndexedDB is the durable fallback below. */
    transientStore = { payload: payload, updatedAt: updatedAt };
    return saved;
  };

  /* ------------------------------------------------------------------ *
   * IndexedDB mirror (large catalogues beyond localStorage quota)
   * ------------------------------------------------------------------ */

  var idbPromise = null;

  var openCatalogueDb = function () {
    if (idbPromise) return idbPromise;

    var opening = new Promise(function (resolve) {
      if (typeof indexedDB === "undefined" || !indexedDB) {
        resolve(null);
        return;
      }

      try {
        var request = indexedDB.open("lurei_catalogue", 1);

        request.onupgradeneeded = function () {
          var db = request.result;
          if (!db.objectStoreNames.contains("catalogue")) {
            db.createObjectStore("catalogue");
          }
        };
        request.onsuccess = function () {
          var db = request.result;
          try {
            db.onversionchange = function () {
              try { db.close(); } catch (closeError) {}
              idbPromise = null;
            };
          } catch (versionError) {}
          resolve(db);
        };
        request.onerror = function () {
          if (idbPromise === opening) idbPromise = null;
          resolve(null);
        };
        request.onblocked = function () {
          if (idbPromise === opening) idbPromise = null;
          resolve(null);
        };
      } catch (error) {
        if (idbPromise === opening) idbPromise = null;
        resolve(null);
      }
    });

    idbPromise = opening;
    opening.then(function (db) {
      if (!db && typeof indexedDB !== "undefined" && indexedDB && idbPromise === opening) {
        idbPromise = null;
      }
    });
    return idbPromise;
  };

  var idbPut = function (key, record) {
    return openCatalogueDb()
      .then(function (db) {
        if (!db) return false;
        return new Promise(function (resolve) {
          var settled = false;
          var finish = function (ok) {
            if (settled) return;
            settled = true;
            resolve(ok);
          };
          try {
            var transaction = db.transaction("catalogue", "readwrite");
            transaction.oncomplete = function () { finish(true); };
            transaction.onerror = function () { finish(false); };
            transaction.onabort = function () { finish(false); };
            transaction.objectStore("catalogue").put(record, key);
          } catch (error) {
            finish(false);
          }
        });
      })
      .catch(function () {
        return false;
      });
  };

  var writeCatalogueDb = function (payload, updatedAt) {
    return idbPut("master", { updatedAt: updatedAt, payload: payload });
  };

  /* Recycle-bin mirror — the durable copy of `lurei_recycle_bin`. The entries
     are stored wrapped in the bin's own shape ({id, product, deletedAt,
     origin}) rather than as bare products, so the generic recovery sweep
     ignores them (a binned product is deleted and tombstoned — it must never
     be merged back into the live catalogue by recovery), while the boot-time
     bin reconciliation reads this exact shape to re-materialize entries the
     localStorage layer lost to a quota failure. */
  var writeBinMirrorDb = function (entries) {
    return idbPut("recycleBin", {
      updatedAt: new Date().toISOString(),
      payload: { products: entries, removed: [] },
    });
  };

  var readBinMirrorDb = function () {
    return openCatalogueDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var transaction = db.transaction("catalogue", "readonly");
          var request = transaction.objectStore("catalogue").get("recycleBin");
          request.onsuccess = function () {
            var payload = request.result && request.result.payload;
            resolve(
              payload && Array.isArray(payload.products) ? payload.products : null
            );
          };
          request.onerror = function () {
            resolve(null);
          };
        } catch (error) {
          resolve(null);
        }
      });
    }).catch(function () {
      return null;
    });
  };

  /* Boot-time bin reconciliation: if a quota failure ever cost the
     localStorage bin an entry, the IndexedDB mirror hands it back. Entries
     already in localStorage are never touched, and nothing is ever removed
     by this path — it can only restore what was lost. */
  var reconcileRecycleBin = function () {
    return readBinMirrorDb().then(function (mirrored) {
      if (!Array.isArray(mirrored) || !mirrored.length) return false;
      var known = {};
      readRecycleBin().forEach(function (entry) {
        known[String(entry.id)] = true;
      });
      /* A stale mirror may still hold an entry that was restored (or is
         active again): never re-bin something currently live, otherwise a
         later Empty Bin could permanently delete live stock. */
      var activeStore = null;
      try {
        activeStore = readStore();
      } catch (error) {
        activeStore = null;
      }
      if (activeStore && Array.isArray(activeStore.products)) {
        activeStore.products.forEach(function (product) {
          if (product && product.id !== null && product.id !== undefined) {
            known[String(product.id)] = true;
          }
        });
      }
      var blockState = makeBlockState([]);
      var missing = mirrored.filter(function (entry) {
        if (!entry || !isPlainProduct(entry.product) || known[String(entry.id)]) return false;
        /* A permanently purged / quarantined record is never re-materialized
           from a stale mirror, even if the write that emptied the bin failed. */
        return !blockReasonForProduct(entry.product, blockState, {
          matchPurgeTitle: true,
          matchBinTitle: true,
        });
      });
      if (!missing.length) return false;
      var bin = readRecycleBin();
      missing.forEach(function (entry) {
        var clean = sanitize(entry.product);
        if (!clean) return;
        bin.unshift({
          id: String(clean.id),
          product: clean,
          deletedAt: normalizeDateAdded(entry.deletedAt) || new Date().toISOString(),
          origin: String(entry.origin || "recovered"),
        });
      });
      writeRecycleBin(bin);
      console.warn(
        "[Catalogue] recycle bin: re-materialized " +
          missing.length +
          " lost entry(ies) from the IndexedDB mirror."
      );
      return true;
    }).catch(function () {
      return false;
    });
  };

  var readCatalogueDb = function () {
    return openCatalogueDb()
      .then(function (db) {
        if (!db) return null;

        return new Promise(function (resolve) {
          try {
            var transaction = db.transaction("catalogue", "readonly");
            var request = transaction.objectStore("catalogue").get("master");
            request.onsuccess = function () {
              resolve(request.result || null);
            };
            request.onerror = function () {
              resolve(null);
            };
          } catch (error) {
            resolve(null);
          }
        });
      })
      .catch(function () {
        return null;
      });
  };

  var idbWriteTimer = null;
  var pendingIndexedDbWrite = null;

  var flushIndexedDbWrite = function () {
    if (!pendingIndexedDbWrite) return Promise.resolve(false);
    var record = pendingIndexedDbWrite;
    pendingIndexedDbWrite = null;
    clearTimeout(idbWriteTimer);
    idbWriteTimer = null;
    return writeCatalogueDb(record.payload, record.updatedAt);
  };

  var scheduleIndexedDbWrite = function (payload, updatedAt, immediate) {
    pendingIndexedDbWrite = { payload: payload, updatedAt: updatedAt };

    if (immediate) {
      flushIndexedDbWrite();
      return;
    }

    clearTimeout(idbWriteTimer);
    idbWriteTimer = setTimeout(flushIndexedDbWrite, 150);
  };

  /* Validate and normalise an IndexedDB snapshot before it is allowed to
     replace localStorage. Schema drift, malformed payloads, quarantined rows
     and partial snapshots are all handled here; a bad mirror can never blank
     a live catalogue. */
  var sanitizeMirrorPayload = function (rawPayload) {
    var source = rawPayload;
    if (Array.isArray(source)) source = { products: source, removed: [] };
    if (!isPlainProduct(source)) return null;
    var rows = unwrapProductRows(source);
    if (!rows) return null;

    var removed = normalizeRemovedList(source.removed);
    var blockState = makeBlockState(removed);
    var products = rows
      .filter(isPlainProduct)
      .map(sanitize)
      .filter(Boolean)
      .filter(isUsable)
      .filter(function (product) {
        return !blockReasonForProduct(product, blockState, {
          matchPurgeTitle: false,
          matchBinTitle: false,
        });
      });

    return {
      version: STORE_VERSION,
      products: products,
      removed: removed,
    };
  };

  /* Local storage may hold an older generation after a quota failure, so the
     IndexedDB record is compared by timestamp and promoted when it is newer.
     The memo is cleared once each read settles, so a later call (cross-tab
     notification, focus refresh) can promote an even newer record. A newer
     but partial snapshot is merged with the live products it omitted unless
     the mirror explicitly tombstoned them, never replacing the catalogue
     wholesale. */
  var hydrateFromIndexedDbPromise = null;
  var hydrateFromIndexedDb = function () {
    if (hydrateFromIndexedDbPromise) return hydrateFromIndexedDbPromise;

    var run = readCatalogueDb()
      .then(function (record) {
        if (!record || typeof record !== "object" || !record.payload) return false;
        var stamp = Number(record.updatedAt);
        if (!isFinite(stamp) || stamp <= 0) return false;

        var payload = sanitizeMirrorPayload(record.payload);
        if (!payload) return false;

        var local = readLocalEnvelope();
        var current = Number(local.updatedAt) || 0;
        if (transientStore && transientStore.updatedAt > current) {
          current = transientStore.updatedAt;
        }
        if (stamp <= current) return false;

        var localStore = readStore();
        var localCount = localStore.products.length;

        /* An empty snapshot with no tombstones is the signature of a broken
           write, not a deliberate wipe (deliberate deletes leave tombstones). */
        if (!payload.products.length && !payload.removed.length && localCount) {
          console.warn("[Catalogue] ignored empty IndexedDB snapshot with no tombstones.");
          return false;
        }

        var removedSet = {};
        payload.removed.forEach(function (id) { removedSet[id] = true; });
        var mergedProducts = payload.products.slice();
        var indexById = {};
        var indexByTitle = {};
        mergedProducts.forEach(function (product, index) {
          var id = productIdKey(product.id);
          var titleKey = normalizeTitle(product.title);
          if (id) indexById[id] = index;
          if (titleKey) indexByTitle[titleKey] = index;
        });

        if (localCount) {
          localStore.products.forEach(function (product) {
            var id = productIdKey(product.id);
            var titleKey = normalizeTitle(product.title);
            if (id && removedSet[id]) return;
            var matchIndex = -1;
            if (id && Object.prototype.hasOwnProperty.call(indexById, id)) {
              matchIndex = indexById[id];
            } else if (
              titleKey &&
              Object.prototype.hasOwnProperty.call(indexByTitle, titleKey)
            ) {
              matchIndex = indexByTitle[titleKey];
            }

            if (matchIndex === -1) {
              /* Local row omitted by a partial newer snapshot and not
                 tombstoned by it: keep it instead of wiping active stock. */
              matchIndex = mergedProducts.length;
              mergedProducts.push(product);
              if (id) indexById[id] = matchIndex;
              if (titleKey) indexByTitle[titleKey] = matchIndex;
              return;
            }

            /* Same product in a newer mirror row that lost its image/gallery
               (schema drift / partial snapshot): never blank a valid local
               cached photo that is still recoverable. */
            var incoming = mergedProducts[matchIndex];
            var incomingGallery =
              Array.isArray(incoming.images) && incoming.images.length
                ? incoming.images
                : [];
            var localGallery =
              Array.isArray(product.images) && product.images.length
                ? product.images
                : product.image
                  ? [product.image]
                  : [];
            if (!incomingGallery.length && localGallery.length) {
              mergedProducts[matchIndex] = Object.assign({}, incoming, {
                image: product.image || localGallery[0],
                images: localGallery.slice(),
              });
            }
          });
        }

        if (!mergedProducts.length && localCount) {
          console.warn("[Catalogue] ignored IndexedDB snapshot that would blank the catalogue.");
          return false;
        }

        var finalPayload = {
          version: STORE_VERSION,
          products: mergedProducts,
          removed: payload.removed,
        };
        persistLocal(finalPayload, stamp);
        notify();
        return true;
      })
      .catch(function () {
        return false;
      });

    hydrateFromIndexedDbPromise = run;
    var release = function () {
      if (hydrateFromIndexedDbPromise === run) hydrateFromIndexedDbPromise = null;
    };
    run.then(release, release);
    return run;
  };

  /* ------------------------------------------------------------------ *
   * Deep storage extraction & recovery (comprehensive sweep)
   *
   * Owner-added products can be cached in far more places than the
   * active catalogue keys, and a broken generation must never erase
   * them. The sweep below inspects every possible cache:
   *
   *   1. localStorage — the chunked catalogue keys (lurei_products,
   *      lurei_products__meta, every lurei_products__chunk_* generation,
   *      including stale ones), the legacy monolithic key, and any other
   *      key whose value turns out to carry product-shaped data. Chunk
   *      keys are salvaged one key at a time, so a corrupted or
   *      half-written generation still yields its healthy chunks.
   *   2. sessionStorage — every key (tab-scoped snapshots written
   *      during admin hand-offs).
   *   3. IndexedDB — every database reported by indexedDB.databases()
   *      (or the known mirror when enumeration is unavailable), every
   *      object store inside each database, and every record in each
   *      store — not only the reserved "master" record.
   *
   * Everything product-shaped and usable is merged, deduplicated by id
   * and title (richer records win ties), dummy/test seed rows are
   * permanently purged into a registry that also keeps them out of
   * every future resolve(), and the authoritative merged catalogue is
   * written back to localStorage and the IndexedDB mirror so it stays
   * persistent across refreshes. Recovered inventory can never be
   * displaced by defaults: resolve() layers the store on top of any
   * default list, and the purge registry blocks dummy rows from
   * re-entering through any data source.
   * ------------------------------------------------------------------ */

  var PURGE_STORAGE_KEY = "lurei_purged_items";
  var lastRecoveryReport = null;
  /* The newest verified master inventory from a completed sweep. Every
     save path below re-attaches this before writing, so an admin's add,
     edit, stock or price change can never overwrite or wipe the
     recovered owner products — even after a quota wipe or a partial
     localStorage failure leaves the active store empty. */
  var lastVerifiedInventory = [];

  var normalizeTitle = function (value) {
    return String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  };

  var readPurgeRegistry = function () {
    var raw = readFlag(PURGE_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === "") return [];
    var parsed = parseStoredJSON(raw, null, PURGE_STORAGE_KEY);
    if (parsed === null) return [];
    if (!Array.isArray(parsed)) {
      quarantineStoredKey(PURGE_STORAGE_KEY, "invalid purge registry");
      return [];
    }
    return parsed.filter(function (entry) {
      if (!isPlainProduct(entry)) return false;
      var hasTitle = typeof entry.title === "string" && entry.title.trim() !== "";
      var hasId = entry.id !== undefined && entry.id !== null && String(entry.id) !== "";
      return hasTitle || hasId;
    });
  };

  var addToPurgeRegistry = function (purgedEntries) {
    try {
      var stored = readPurgeRegistry();
      var titles = {};
      var ids = {};
      stored.forEach(function (entry) {
        var titleKey = normalizeTitle(entry.title);
        if (titleKey) titles[titleKey] = true;
        var idKey = productIdKey(entry.id);
        if (idKey) ids[idKey] = true;
      });

      (Array.isArray(purgedEntries) ? purgedEntries : []).forEach(function (entry) {
        if (!isPlainProduct(entry)) return;
        var titleKey = normalizeTitle(entry.title);
        var idKey = productIdKey(entry.id);
        if (!titleKey && !idKey) return;
        /* Dedupe only when both supplied keys are already recorded, so a
           brand-new product reusing an old title still gets its own id
           permanently blocked when it is later deleted too. */
        if ((!titleKey || titles[titleKey]) && (!idKey || ids[idKey])) return;
        if (titleKey) titles[titleKey] = true;
        if (idKey) ids[idKey] = true;
        stored.push({
          id: entry.id !== undefined && entry.id !== null ? entry.id : undefined,
          title: typeof entry.title === "string" ? entry.title : "",
          reason: String(entry.reason || "dummy"),
          source: String(entry.source || ""),
          at: Date.now(),
        });
      });

      /* Cap the registry so it can never bloat localStorage. */
      if (stored.length > 400) stored = stored.slice(stored.length - 400);
      writeFlag(PURGE_STORAGE_KEY, JSON.stringify(stored));
    } catch (error) {}
  };

  /* ------------------------------------------------------------------ *
   * Verified base vault — "lurei_verified_products"
   * ------------------------------------------------------------------ *
   * The 200% recovery guarantee. Every verified owner product is written
   * here ONCE and then only ever merged into: the writer cannot delete,
   * crop or overwrite vault rows, so wiping the active catalogue keys (a
   * browser data purge, a quota failure, a broken generation) can always
   * be reversed from the vault on the next load. Rows also carry their
   * exact `dateAdded` storage stamp; an owner piece recovered from a
   * legacy cache without one is stamped once at vault admission time, so
   * every vault row permanently carries a timestamp.
   *
   * How each vault row is chosen when a newer copy arrives: the entry with
   * the richer field payload wins (photos, description, badge, stock), he
   * who is richer loses nothing — the written row is the UNION of both so
   * even a partial old record cannot degrade the vault. */
  var readVerifiedRawRows = function () {
    var raw = readFlag(VERIFIED_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === "") return [];
    var parsed = parseStoredJSON(raw, null, VERIFIED_STORAGE_KEY);
    if (parsed === null) return [];
    var rows = unwrapProductRows(parsed);
    if (!rows) {
      quarantineStoredKey(VERIFIED_STORAGE_KEY, "invalid verified vault wrapper");
      return [];
    }
    return rows;
  };

  var readVerifiedBase = function () {
    var purgeState = makePurgeState();
    return readVerifiedRawRows()
      .filter(isPlainProduct)
      .map(sanitize)
      .filter(Boolean)
      .filter(isUsable)
      .filter(function (row) {
        return !blockReasonForProduct(row, purgeState, { matchPurgeTitle: false });
      });
  };

  /* The vault's "core": the frozen member list captured at the moment the
     vault was FIRST persisted. Classification must stay stable for the
     lifetime of the store: every row admitted in that first lock counts as
     verified OWNER base; anything added later (via store.add) is an
     admin-added product for the `lurei_new_admin_products` registry even
     though the vault also absorbs a safety copy of it (200% guarantee).
     Without this freeze, the registry would re-derive each commit against
     the growing vault and silently drop admin rows. */
  var readVerifiedCore = function () {
    var raw = readFlag(VERIFIED_STORAGE_KEY);
    var parsed = raw === null || raw === undefined || raw === ""
      ? null
      : parseStoredJSON(raw, null, VERIFIED_STORAGE_KEY);
    var rows = [];
    var members = null;
    if (Array.isArray(parsed)) {
      rows = parsed;
    } else if (isPlainProduct(parsed) && Array.isArray(parsed.products)) {
      rows = parsed.products;
      if (Array.isArray(parsed.members)) members = parsed.members;
    } else if (parsed !== null && raw !== null && raw !== undefined && raw !== "") {
      quarantineStoredKey(VERIFIED_STORAGE_KEY, "invalid verified vault wrapper");
    }

    /* Legacy vault (no frozen member list): fall back to every row. */
    if (!members) members = rows.map(function (row) {
      return normalizeTitle(row && row.title);
    }).filter(Boolean);

    var wanted = {};
    members.forEach(function (title) {
      if (typeof title === "string" && title) {
        wanted[normalizeTitle(title)] = true;
      }
    });

    var core = {};
    rows.filter(isPlainProduct).forEach(function (row) {
      var titleKey = normalizeTitle(row.title);
      if (titleKey && wanted[titleKey]) {
        core[titleKey] = true;
        if (row.id !== null && row.id !== undefined) {
          core[String(row.id)] = true;
        }
      }
    });
    return core;
  };

  var RICHER_SCORE_KEYS = ["image", "images", "description", "badge", "stock", "outOfStock"];

  var vaultRichnessOf = function (product) {
    var score = 0;
    RICHER_SCORE_KEYS.forEach(function (key) {
      var v = product[key];
      if (Array.isArray(v) ? v.length > 0 : (v !== null && v !== undefined && v !== "" && v !== false)) {
        score += 1;
      }
    });
    return score;
  };

  /* Merge-only vault writer. `incoming` may be a full catalogue; anything
     already in the vault stays, and the vault row can only ever GAIN
     fields. Explicitly tombstoned ids are skipped so a genuine deletion
     still holds even against the vault. Returns the number of rows the
     vault now holds (or null when the write was refused — fallback copy). */
  var ensureVerifiedVault = function (products, tombstoneIds) {
    var incoming = (Array.isArray(products) ? products : []).filter(isPlainProduct);
    if (!incoming.length) return null;

    var removed = {};
    (Array.isArray(tombstoneIds) ? tombstoneIds : []).forEach(function (id) {
      removed[String(id)] = true;
    });

    /* Scrub pass: any dummy/test row that reached the vault through an older
       build (or a hand-edit) is dropped here, so the vault key itself is
       cleaned on the next merge and the junk can never re-seed the
       storefront. Inspect the RAW vault rows because readVerifiedBase()
       already filters them; without that the scrub would never be counted
       and persisted. Legitimate owner rows are never touched — only rows the
       shared dummy detector flags. */
    var scrubbedTitles = {};
    var scrubbedCount = 0;
    readVerifiedRawRows().forEach(function (row) {
      if (!isPlainProduct(row)) {
        scrubbedCount++;
        return;
      }
      if (isDummyItem(row)) {
        scrubbedCount++;
        var scrubKey = normalizeTitle(row.title);
        if (scrubKey) scrubbedTitles[scrubKey] = true;
      }
    });
    var vault = readVerifiedBase();

    /* The frozen member list: read it from the existing payload if the vault
       was already locked; it must never grow afterwards. */
    var existingVaultPayload = parseStoredJSON(
      readFlag(VERIFIED_STORAGE_KEY),
      null,
      VERIFIED_STORAGE_KEY
    );
    var members = isPlainProduct(existingVaultPayload) && Array.isArray(existingVaultPayload.members)
      ? existingVaultPayload.members.slice()
      : null;
    if (members && scrubbedCount) {
      members = members.filter(function (title) {
        return !scrubbedTitles[normalizeTitle(title)];
      });
    }

    var indexById = {};
    var indexByTitle = {};
    vault.forEach(function (row, position) {
      indexById[String(row.id)] = position;
      indexByTitle[normalizeTitle(row.title)] = position;
    });

    var blockState = makeBlockState(removed);
    var admitted = [];
    incoming.forEach(function (entry) {
      if (isDummyItem(entry)) return;
      var clean = sanitize(entry);
      if (!clean || !isUsable(clean)) return;

      var id = clean.id === null || clean.id === undefined ? "" : String(clean.id);
      var titleKey = normalizeTitle(clean.title);
      if (id && removed[id]) return;
      if (
        blockReasonForProduct(clean, blockState, {
          matchPurgeTitle: false,
          matchBinTitle: false,
        })
      ) {
        return;
      }

      var position = indexById[id];
      if (position === undefined && titleKey in indexByTitle) {
        position = indexByTitle[titleKey];
      }

      if (position === undefined) {
        /* Legacy row without a date: stamp it once, permanently, with the
           timestamp that this save wrote it into the vault. */
        if (!clean.dateAdded) clean.dateAdded = new Date().toISOString();
        vault.push(clean);
        indexById[String(clean.id)] = vault.length - 1;
        indexByTitle[normalizeTitle(clean.title)] = vault.length - 1;
        admitted.push(clean.title);
        return;
      }

      var current = vault[position];
      var richerIncoming = vaultRichnessOf(clean) > vaultRichnessOf(current);
      if (richerIncoming) {
        /* Union merge: keep whichever version is richer, but the merged row
           never loses the earliest timestamp. */
        var keptDate = current.dateAdded || clean.dateAdded;
        vault[position] = Object.assign({}, current, clean, {
          dateAdded: keptDate,
        });
      }
      if (!vault[position].dateAdded) {
        vault[position].dateAdded = clean.dateAdded || new Date().toISOString();
      }
    });

    if (!admitted.length && !scrubbedCount) return vault.length;

    /* First lock: freeze the member list to exactly what the vault held at
       that moment. Later commits re-use it unchanged. */
    if (!members) {
      members = vault.map(function (row) {
        return normalizeTitle(row.title);
      }).filter(Boolean);
    }

    var payload = {
      version: STORE_VERSION,
      products: vault,
      members: members,
      lockedAt: new Date().toISOString(),
    };
    /* Best-effort quota safety: indexedDB already mirrors the catalogue, and
       this write shrinks the vault to its essential rows only when
       localStorage refuses the full envelope. */
    try {
      localStorage.setItem(VERIFIED_STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      try {
        var slim = {
          version: STORE_VERSION,
          products: vault.map(function (row) {
            var lite = sanitize(row);
            if (!lite) return null;
            delete lite.images;
            delete lite.description;
            return lite;
          }).filter(Boolean),
          members: members,
          lockedAt: new Date().toISOString(),
        };
        localStorage.setItem(VERIFIED_STORAGE_KEY, JSON.stringify(slim));
      } catch (slimError) {
        /* IndexedDB mirror still holds the full catalogue — recovery
           remains possible even when every localStorage write failed. */
      }
    }
    return vault.length;
  };

  /* PERMANENT VAULT WIPE — the deliberate destructive exception to the
     merge-only rule above, used only by the Recycle Bin's Permanent Delete.
     Removes the purged rows (matched by id AND frozen-title) from
     `lurei_verified_products`, drops their titles from the frozen member
     list, and also forgets them from the in-memory wipe-guard inventory so
     verifiedProtectionList() can never re-attach them. The tombstone in the
     master store stays behind as the final resurrection guard — it is a
     deletion marker, not product data. */
  var purgeVerifiedRows_ = function (ids, titles) {
    var wantedIds = {};
    (Array.isArray(ids) ? ids : [ids]).forEach(function (id) {
      if (id !== null && id !== undefined && String(id) !== "") wantedIds[String(id)] = true;
    });
    var wantedTitles = {};
    (Array.isArray(titles) ? titles : [titles]).forEach(function (title) {
      var key = normalizeTitle(title);
      if (key) wantedTitles[key] = true;
    });
    if (!Object.keys(wantedIds).length && !Object.keys(wantedTitles).length) return false;

    var vaultRaw = readFlag(VERIFIED_STORAGE_KEY);
    if (vaultRaw === null || vaultRaw === undefined || vaultRaw === "") return false;
    var parsed = parseStoredJSON(vaultRaw, null, VERIFIED_STORAGE_KEY);
    if (parsed === null) return false;
    var rows = unwrapProductRows(parsed);
    var members = isPlainProduct(parsed) && Array.isArray(parsed.members)
      ? parsed.members.slice()
      : null;
    if (!rows) {
      quarantineStoredKey(VERIFIED_STORAGE_KEY, "invalid verified vault wrapper");
      return false;
    }

    var kept = rows.filter(function (row) {
      if (!isPlainProduct(row)) return true;
      var rowId = row.id === null || row.id === undefined ? "" : String(row.id);
      var rowTitleKey = normalizeTitle(row.title);
      if (rowId && wantedIds[rowId]) return false;
      if (rowTitleKey && wantedTitles[rowTitleKey]) return false;
      return true;
    });
    if (kept.length === rows.length) return false;

    if (members) {
      members = members.filter(function (title) {
        return !wantedTitles[normalizeTitle(title)];
      });
    }

    var write = function (payloadRows, payloadMembers) {
      var payload = {
        version: STORE_VERSION,
        products: payloadRows,
        members: payloadMembers || payloadRows.map(function (row) {
          return normalizeTitle(row.title);
        }).filter(Boolean),
        lockedAt: new Date().toISOString(),
      };
      try {
        localStorage.setItem(VERIFIED_STORAGE_KEY, JSON.stringify(payload));
      } catch (error) {
        try {
          var slim = {
            version: STORE_VERSION,
            products: payloadRows.map(function (row) {
              var lite = sanitize(row);
              if (!lite) return null;
              delete lite.images;
              delete lite.description;
              return lite;
            }).filter(Boolean),
            members: payload.members,
            lockedAt: new Date().toISOString(),
          };
          localStorage.setItem(VERIFIED_STORAGE_KEY, JSON.stringify(slim));
        } catch (slimError) {}
      }
    };
    write(kept, members);

    /* Forget the rows in the in-memory wipe-guard as well. */
    if (Array.isArray(lastVerifiedInventory) && lastVerifiedInventory.length) {
      lastVerifiedInventory = lastVerifiedInventory.filter(function (row) {
        if (!isPlainProduct(row)) return true;
        var rowId = row.id === null || row.id === undefined ? "" : String(row.id);
        var rowTitleKey = normalizeTitle(row.title);
        if (rowId && wantedIds[rowId]) return false;
        if (rowTitleKey && wantedTitles[rowTitleKey]) return false;
        return true;
      });
    }
    return true;
  };

  /* ------------------------------------------------------------------ *
   * Dedicated admin-added registry — "lurei_new_admin_products"
   * ------------------------------------------------------------------ *
   * Every piece that entered the catalogue through the Admin Dashboard's
   * Save & Exit editor is mirrored here, alongside the master inventory,
   * carrying its exact `dateAdded` creation timestamp. The registry is
   * DERIVED from each committed store to stay perfectly in step: a product
   * is "admin-added" when it neither belongs to the built-in defaults nor
   * to the verified vault. */
  var readAdminNew = function () {
    var raw = readFlag(ADMIN_NEW_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === "") return [];
    var parsed = parseStoredJSON(raw, null, ADMIN_NEW_STORAGE_KEY);
    if (parsed === null) return [];
    var rows = unwrapProductRows(parsed);
    if (!rows) {
      quarantineStoredKey(ADMIN_NEW_STORAGE_KEY, "invalid admin registry wrapper");
      return [];
    }
    /* Dummy/test, tombstoned, recycled and permanently purged entries are
       filtered on every read, so an erroneous row that slipped into
       "lurei_new_admin_products" can never reach the storefront, the
       dashboard or the recovery sweep — even before the next commit rewrites
       the registry without it. */
    var blockState = makeBlockState(readStore().removed);
    return rows
      .filter(isPlainProduct)
      .map(sanitize)
      .filter(Boolean)
      .filter(isUsable)
      .filter(function (product) {
        return !blockReasonForProduct(product, blockState, {
          matchPurgeTitle: false,
          matchBinTitle: false,
        });
      });
  };

  var writeAdminNew = function (rows) {
    var payload = {
      version: STORE_VERSION,
      products: rows,
      updatedAt: new Date().toISOString(),
    };
    try {
      localStorage.setItem(ADMIN_NEW_STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {}
  };

  /* A legacy admin piece (added before the vault existed) may arrive here
     without a timestamp: it is stamped with the exact moment of this first
     registration, and that is then permanent — the same "storage timestamp"
     rule the vault follows. */
  var syncAdminNewProducts = function (payload) {
    if (!isPlainProduct(payload) || !Array.isArray(payload.products)) return false;
    /* A blank store with no tombstones is an accidental-wipe signature
       (reset, browser purge, failed write), not a real catalogue state:
       the registry must stay untouched so its timestamped records can
       rehydrate the catalogue via the recovery sweep. A deliberate
       deletion always leaves at least one tombstone id behind. */
    if (!payload.products.length && !(payload.removed && payload.removed.length)) {
      return false;
    }
    var removed = {};
    if (Array.isArray(payload.removed)) {
      payload.removed.forEach(function (id) { removed[String(id)] = true; });
    }
    var blockState = makeBlockState(payload.removed || []);

    /* Classification uses the FROZEN vault core (the verified owner base as
       it existed at first lock), not the live vault — the vault absorbs a
       safety copy of every admin product too, and deriving against the
       growing vault would silently drop admin rows on the next commit. */
    var vault = readVerifiedCore();

    var rows = [];
    payload.products.forEach(function (product) {
      if (!isPlainProduct(product) || isDummyItem(product)) return;
      var clean = sanitize(product);
      if (!clean || !isUsable(clean)) return;
      var id = clean.id === null || clean.id === undefined ? "" : String(clean.id);
      if (id && removed[id]) return;
      if (
        blockReasonForProduct(clean, blockState, {
          matchPurgeTitle: false,
          matchBinTitle: false,
        })
      ) {
        return;
      }
      var titleKey = normalizeTitle(clean.title);
      if (titleKey && vault[titleKey]) return; /* verified base product, not new admin stock */
      if (id && vault[id]) return;
      if (!clean.dateAdded) clean.dateAdded = new Date().toISOString();
      rows.push(clean);
    });
    writeAdminNew(rows);
    return true;
  };

  /* ------------------------------------------------------------------ *
   * Recycle bin — "lurei_recycle_bin"
   * ------------------------------------------------------------------ *
   * The permanent-delete workflow. A deletion never destroys data: the FULL
   * product record (every A-to-Z detail, photos, price, stock, badge and
   * its `dateAdded` stamp) moves into the bin with a `deletedAt` stamp.
   * Restoring puts it straight back into the active catalogue; purging is
   * the only destructive step, and it must be done deliberately. */
  var readRecycleBin = function () {
    var raw = readFlag(RECYCLE_BIN_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === "") return [];
    var parsed = parseStoredJSON(raw, null, RECYCLE_BIN_STORAGE_KEY);
    if (parsed === null) return [];
    if (!Array.isArray(parsed)) {
      quarantineStoredKey(RECYCLE_BIN_STORAGE_KEY, "invalid recycle bin");
      return [];
    }
    var out = [];
    parsed.forEach(function (entry) {
      if (!isPlainProduct(entry) || !isPlainProduct(entry.product)) return;
      if (isDummyItem(entry.product)) return;
      var clean = sanitize(entry.product);
      if (!clean || !isUsable(clean)) return;
      out.push(Object.assign({}, entry, { id: String(clean.id), product: clean }));
    });
    return out;
  };

  var writeRecycleBin = function (entries) {
    var payload = JSON.stringify(entries);
    try {
      localStorage.setItem(RECYCLE_BIN_STORAGE_KEY, payload);
    } catch (quotaError) {
      /* Quota / private-mode fallback: retry with a slim payload (photos and
         long descriptions dropped) so the binned record — its id, price,
         category, stock and deletion stamp — still survives locally instead
         of vanishing because the bin grew past the remaining quota. */
      try {
        var slim = entries.map(function (entry) {
          var lite = {};
          for (var field in entry) {
            if (Object.prototype.hasOwnProperty.call(entry, field)) lite[field] = entry[field];
          }
          if (isPlainProduct(lite.product)) {
            var product = sanitize(lite.product);
            if (!product) return null;
            delete product.images;
            delete product.description;
            lite.product = product;
          }
          return lite;
        }).filter(Boolean);
        localStorage.setItem(RECYCLE_BIN_STORAGE_KEY, JSON.stringify(slim));
      } catch (slimError) {
        console.warn(
          "[Catalogue] recycle bin could not be written to localStorage; the IndexedDB mirror below still holds it:",
          quotaError && quotaError.message
        );
      }
    }
    /* Write-through mirror: the full (unslimmed) bin always lands in the
       IndexedDB mirror, and a boot-time reconciliation re-materializes any
       entry the localStorage layer lost. */
    writeBinMirrorDb(entries);
  };

  var addToRecycleBin = function (record) {
    if (!record || !isPlainProduct(record.product)) return false;
    var clean = sanitize(record.product);
    if (!clean) return false;
    var bin = readRecycleBin().filter(function (entry) {
      return String(entry.id) !== String(record.id);
    });
    bin.unshift({
      id: String(clean.id),
      product: clean,
      deletedAt: normalizeDateAdded(record.deletedAt) || new Date().toISOString(),
      origin: String(record.origin || "admin-dashboard"),
    });
    writeRecycleBin(bin);
    return true;
  };

  var removeFromRecycleBin = function (ids) {
    var wanted = {};
    (Array.isArray(ids) ? ids : [ids]).forEach(function (id) {
      if (id !== null && id !== undefined) wanted[String(id)] = true;
    });
    var bin = readRecycleBin();
    var kept = bin.filter(function (entry) {
      return !wanted[String(entry.id)];
    });
    if (kept.length === bin.length) return false;
    writeRecycleBin(kept);
    return true;
  };

  /* Product record finder for the bin capture + restore workflow: searches
     ascending authority (active store, verified vault, admin registry). */
  var findProductRecord = function (id) {
    var key = String(id);
    var hunt = [function () {
      var storeProducts = readStore().products;
      for (var i = 0; i < storeProducts.length; i++) {
        if (String(storeProducts[i].id) === key) return storeProducts[i];
      }
      return null;
    }, function () {
      var vault = readVerifiedBase();
      for (var i = 0; i < vault.length; i++) {
        if (String(vault[i].id) === key) return vault[i];
      }
      return null;
    }, function () {
      var adminRows = readAdminNew();
      for (var i = 0; i < adminRows.length; i++) {
        if (String(adminRows[i].id) === key) return adminRows[i];
      }
      return null;
    }];
    for (var step = 0; step < hunt.length; step++) {
      try {
        var found = hunt[step]();
        if (found) return found;
      } catch (error) {}
    }
    return null;
  };

  /* Dummy/test seed rows are recognised by shape and by title. A generic
     seed name ("Test Product", "Item 3", "Sample Widget", "demo") or an
     explicit test flag proves a row was never real inventory, so it is
     purged and registry-blocked instead of being allowed to replace or
     pollute genuine owner products. Real pieces with descriptive names
     never match any pattern below (whole-title match or scoped keyword),
     and every purge is written to the recovery report for auditing. */
  var DUMMY_TITLE_PATTERN =
    /^[\s"'([{]*(test|testing|tester|test product|demo|demo product|dummy|dummy product|sample|sample product|example|example product|placeholder|untitled|new product|product name|product title|my product|default product|product|item|article|jewellery|jewelry|aaa+|asdf+|asdfgh|qwerty|tmp|temp|temporary)[\s\-–—_:.#,0-9)]*[\s"')\]}]*$/i;
  var DUMMY_TITLE_KEYWORD_PATTERN =
    /\b(test|testing|tester|dummy|placeholder|asdf|untitled|lorem ipsum)\b/i;
  var DUMMY_FLAG_KEY_PATTERN = /^(isTest|isTester|isDummy|isPlaceholder|isSample|isDemo|isExample)$/;

  /* Short initials that appeared as junk placeholder rows in old caches.
     These are always quarantined — even when the stale row borrowed a real
     product photo or description — so GL/CS/TL/EI/WL can never paint an
     initials monogram over a valid assets/products file. */
  var DUMMY_INITIALS_TITLES = {
    "gl": true, "cs": true, "tl": true, "ei": true, "wl": true,
    "mf": true, "al": true, "ob": true, "lp": true,
  };

  /* Junk rows observed in live storage: exact test-entry titles (matched
     after normalization) are always junk, and a bare category word ("ring",
     "earrings"...) is junk when the row carries no photo and no copy — a
     real piece always has at least one of the two. Real catalog titles
     ("Lavender Bloom", "Zorei Zircon", ...) never equal a bare category
     word, so legitimate stock can never match these rules. */
  var DUMMY_EXACT_TITLES = { "iiehiia": true, "ring": true };
  var DUMMY_BARE_CATEGORY_TITLES = {
    "ring": true, "rings": true, "earring": true, "earrings": true,
    "necklace": true, "necklaces": true, "bracelet": true, "bracelets": true,
    "bangle": true, "bangles": true, "pendant": true, "pendants": true,
    "chain": true, "chains": true, "hoop": true, "hoops": true,
    "stud": true, "studs": true, "watch": true, "watches": true,
    "set": true, "dress": true,
  };

  var dummyHasAnyImage = function (product) {
    if (sanitizeImage(product.image)) return true;
    if (Array.isArray(product.images)) {
      for (var i = 0; i < product.images.length; i++) {
        if (sanitizeImage(product.images[i])) return true;
      }
    }
    return false;
  };

  var dummyHasAnyDescription = function (product) {
    return !!(String(product.description || product.desc || "").trim());
  };

  var dummyReasonFor = function (product) {
    if (!isPlainProduct(product)) return null;
    for (var key in product) {
      if (DUMMY_FLAG_KEY_PATTERN.test(key) && product[key] === true) {
        return "flagged as test data (" + key + ")";
      }
    }
    var title = String(product.title || product.name || "").trim();
    if (!title) return null;
    var titleKey = normalizeTitle(title);
    if (titleKey && DUMMY_EXACT_TITLES[titleKey]) {
      return "known junk test entry: " + title;
    }
    var compactTitleKey = titleKey.replace(/\s+/g, "");
    if (compactTitleKey && DUMMY_INITIALS_TITLES[compactTitleKey]) {
      return "placeholder initials title: " + title;
    }
    if (
      titleKey &&
      DUMMY_BARE_CATEGORY_TITLES[titleKey] &&
      !dummyHasAnyImage(product) &&
      !dummyHasAnyDescription(product)
    ) {
      return "bare category title with no photo or description: " + title;
    }
    if (DUMMY_TITLE_PATTERN.test(title)) return "generic seed title: " + title;
    if (DUMMY_TITLE_KEYWORD_PATTERN.test(title)) return "test keyword in title: " + title;
    return null;
  };

  var isDummyItem = function (product) {
    return dummyReasonFor(product) !== null;
  };

  /* Order line items and cart lines also carry a title and a price, but
     they carry quantity fields with them; the catalogue never does. */
  var isProductCandidate = function (value) {
    if (!isPlainProduct(value)) return false;
    var title = value.title !== undefined ? value.title : value.name;
    if (typeof title !== "string" || !title.trim()) return false;
    var price = toNumber(value.price);
    if (price === null || price <= 0) return false;
    return (
      !("qty" in value) &&
      !("quantity" in value) &&
      !("productQuantity" in value) &&
      !("lineTotal" in value) &&
      !("customerName" in value) &&
      !("customerPhone" in value)
    );
  };

  /* Envelope sub-keys a snapshot may nest its product list under. */
  var ENVELOPE_KEYS = [
    "payload", "catalogue", "catalog", "data", "snapshot", "state",
    "cache", "backup", "productsBackup", "inventory", "value",
  ];

  /* Recursively digs product-shaped records out of any parsed value:
     bare arrays, {products:[...]} envelopes, {removed:[...]} tombstone
     lists, and one nested envelope level (depth-capped for safety). */
  var ingestValue = function (value, ctx, label, depth) {
    depth = depth || 0;
    if (!value || typeof value !== "object" || depth > 3) return;

    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) {
        ingestValue(value[i], ctx, label, depth + 1);
      }
      return;
    }

    if (isProductCandidate(value)) {
      ctx.consider(value, label);
      return;
    }

    if (Array.isArray(value.products)) {
      for (var p = 0; p < value.products.length; p++) {
        ctx.consider(value.products[p], label);
      }
      if (Array.isArray(value.removed)) ctx.considerRemoved(value.removed);
    } else if (Array.isArray(value.removed)) {
      ctx.considerRemoved(value.removed);
    }

    if (depth < 3) {
      for (var e = 0; e < ENVELOPE_KEYS.length; e++) {
        var inner = value[ENVELOPE_KEYS[e]];
        if (inner && typeof inner === "object") {
          ingestValue(inner, ctx, label, depth + 1);
        }
      }
    }
  };

  /* Storage keys that are definitely not catalogue caches: known entity
     stores (cart/wishlist/orders/auth) plus guards against settings and
     session records. Unknown keys outside these patterns are still
     scanned generically, so a renamed backup key is never missed. */
  var NON_CATALOGUE_STORAGE_KEYS = [
    "lurei_cart", "lurei_wishlist", "lurei_orders", "lurei_user", "lurei_currency",
    "lurei_created_categories", "lurei_admin_editing", "lurei_admin_edit_active",
    "lurei_gas_admin_session", "adminLoggedIn", "isAdminLoggedIn",
    "is_admin_editing_mode", "lurei_admin_token",
    /* The recycle bin holds DELIBERATELY deleted products. It must never be
       treated as a catalogue cache: sweeping it would resurrect pieces the
       owner removed, defeating the whole delete workflow. */
    RECYCLE_BIN_STORAGE_KEY,
    /* Tombstone registry for permanently purged junk rows: its entries carry
       junk titles on purpose, so the purity guard must never scrub them. */
    PURGE_STORAGE_KEY,
    /* Quarantine audit trail: records corrupt keys/rows for review and must
       itself survive every scrub untouched. */
    QUARANTINE_LOG_KEY,
    /* Append-only backup vault, sync queue and sync status must never be
       scrubbed as catalogue caches. */
    BACKUP_VAULT_STORAGE_KEY,
    SYNC_QUEUE_STORAGE_KEY,
    SYNC_STATUS_STORAGE_KEY,
  ];
  var NON_CATALOGUE_KEY_PATTERN =
    /(^|[_\-.])(cart|wishlist|order|invoice|user|auth|login|session|currency|categor|theme|consent|visit|config|flag|log|search|form|thank)(s)?($|[_\-.0-9])/i;

  /* The recovery sweep only trusts catalogue-owned keys. Unknown keys and
     unrelated IndexedDB databases belong to other apps/features on the same
     origin and were the path by which stale non-Lurei rows (kaftans, co-ords,
     maxi dresses…) leaked back into the catalogue. */
  var isCatalogueStorageKey = function (key) {
    if (!key) return false;
    return (
      key === MASTER_STORAGE_KEY ||
      key === STORE_META_KEY ||
      key === VERIFIED_STORAGE_KEY ||
      key === ADMIN_NEW_STORAGE_KEY ||
      key.indexOf(STORE_CHUNK_PREFIX) === 0 ||
      /^lurei_products(?:$|[_.-])/.test(key)
    );
  };

  var recoverFromAllStoragePromise = null;
  var recoverFromAllStorage = async function (force) {
    /* One sweep in flight at a time; overlapping invocations join it.
       The memo clears as soon as a run completes so a later storage
       event, channel message, or page entry point can start a FRESH
       sweep over every cache again — recovery is never a one-shot. */
    if (recoverFromAllStoragePromise && force !== true) {
      return recoverFromAllStoragePromise;
    }
    var run = (async function () {
      var snapshotEnvelope = readEnvelope();
      var startStamp = Number(snapshotEnvelope && snapshotEnvelope.updatedAt) || 0;
      if (startStamp > lastWriteStamp) lastWriteStamp = startStamp;
      var snapshot = readStore();
      var activeRemoved = snapshot.removed.slice();
      var blockState = makeBlockState(activeRemoved);
      var merged = [];
      var mergedRanks = [];
      var indexByKey = {};
      var removedCollector = [];
      var purgedThisRun = [];
      var layers = {};

      /* Recovery layers differ in authority. The verified vault is only the
         last-resort seed; the live store and any snapshot written after this
         sweep began are authoritative for their product's current fields,
         while still allowing a richer/lower layer to fill fields the winning
         row lacks (most importantly a valid cached photo/gallery). */
      var RECOVERY_LAYER = {
        vault: 10,
        backupVault: 20,
        registry: 30,
        cache: 40,
        active: 60,
        newerMirror: 70,
        live: 100,
      };

      var recoveryFieldMissing = function (value) {
        if (value === null || value === undefined) return true;
        if (typeof value === "string") return value.trim() === "";
        if (Array.isArray(value)) return value.length === 0;
        return false;
      };

      /* Merge two copies of the same product without ever discarding a valid
         field the winner lacks. The winning row keeps its conflicting values. */
      var mergeRecoveredProduct = function (base, fallback) {
        var out = Object.assign({}, base);
        Object.keys(fallback || {}).forEach(function (key) {
          if (!recoveryFieldMissing(out[key])) return;
          var value = fallback[key];
          if (recoveryFieldMissing(value)) return;
          out[key] = Array.isArray(value) ? value.slice() : value;
        });
        if (out.image && (!Array.isArray(out.images) || !out.images.length)) {
          out.images = [out.image];
        }
        if (Array.isArray(out.images) && out.images.length) {
          out.image = out.images[0];
        }
        return out;
      };

      var scoreOf = function (product) {
        var score = 0;
        if (product.image) score += 2;
        if (product.images && product.images.length) score += Math.min(product.images.length, 5);
        if (product.description) score += 1 + Math.min(String(product.description).length / 200, 2);
        if (product.badge) score += 1;
        if (product.stock !== null && product.stock !== undefined) score += 1;
        if (product.id !== null && product.id !== undefined && String(product.id) !== "") score += 2;
        return score;
      };

      var numericIdOf = function (product) {
        var num = toNumber(product.id);
        return num === null ? -1 : num;
      };

      var recordPurge = function (entry, source) {
        var reason = dummyReasonFor(entry);
        if (!reason) return;
        var title = String(entry.title || entry.name || "").trim();
        if (!title) return;
        purgedThisRun.push({ id: entry.id == null ? "" : String(entry.id), title: title, source: source || "", reason: reason });
      };

      /* Merge director: deduplicates by id AND by normalized title. Higher-
         authority layers (live/active store, then a newer IndexedDB mirror)
         keep their current field values over default/cached copies; within
         the same layer the richer record wins, and equal records prefer the
         higher numeric id, which is the one a later save assigned. A winning
         row never loses a field the losing copy still has (valid image,
         gallery, description, stock, ...). */
      var consider = function (entry, label, rank) {
        var layer = label || "unknown";
        layers[layer] = (layers[layer] || 0) + 1;
        if (!isPlainProduct(entry)) return;
        if (isDummyItem(entry)) { recordPurge(entry, layer); return; }

        var clean = sanitize(entry);
        if (!clean || !isUsable(clean)) return;
        var priority = typeof rank === "number" ? rank : RECOVERY_LAYER.cache;

        var id = clean.id === null || clean.id === undefined ? "" : String(clean.id);
        /* Tombstones, the recycle bin and the purge registry always outrank
           older cached copies. The active store is authoritative for a freshly
           re-added title, so title-based purge matching only applies to the
           external cache layers. */
        var fromActiveStore = layer === "active store";
        if (
          blockReasonForProduct(clean, blockState, {
            matchPurgeTitle: !fromActiveStore,
            matchBinTitle: !fromActiveStore,
          })
        ) {
          return;
        }
        if (id && activeRemoved.indexOf(id) !== -1) return;

        var titleKey = normalizeTitle(clean.title);
        var primaryKey = id || titleKey;
        if (!primaryKey) return;

        var position = indexByKey[primaryKey];
        if (position === undefined && primaryKey !== titleKey) {
          position = indexByKey[titleKey];
        }

        if (position === undefined) {
          indexByKey[primaryKey] = merged.length;
          if (titleKey && titleKey !== primaryKey) indexByKey[titleKey] = merged.length;
          merged.push(clean);
          mergedRanks.push(priority);
          return;
        }

        var current = merged[position];
        var currentRank = mergedRanks[position] || 0;
        var currentScore = scoreOf(current);
        var challengerScore = scoreOf(clean);
        var takeChallenger =
          priority > currentRank ||
          (priority === currentRank &&
            (challengerScore > currentScore ||
              (challengerScore === currentScore && numericIdOf(clean) > numericIdOf(current))));

        if (takeChallenger) {
          merged[position] = mergeRecoveredProduct(clean, current);
          mergedRanks[position] = priority;
          indexByKey[primaryKey] = position;
          if (titleKey && titleKey !== primaryKey) indexByKey[titleKey] = position;
        } else {
          merged[position] = mergeRecoveredProduct(current, clean);
        }
      };

      var considerRemoved = function (value) {
        if (value === null || value === undefined) return;
        var list = Array.isArray(value) ? value : [value];
        list.forEach(function (entry) {
          var key = String(entry);
          if (key && removedCollector.indexOf(key) === -1) removedCollector.push(key);
        });
      };

      var ctx = {
        consider: consider,
        considerRemoved: considerRemoved,
      };

      /* Seed with the permanent verified vault first: locked owner products
         restore even when the active store AND every other cache were
         simultaneously wiped. Then the live store so its records always
         survive a sweep even when every other cache is empty. */
      readVerifiedBase().forEach(function (product) {
        consider(product, "verified vault", RECOVERY_LAYER.vault);
      });
      /* Local Storage Vault snapshots are an immutable recovery layer below
         the verified/admin/active layers. Newest snapshots are considered
         first; tombstones, recycle-bin and purge filters in consider() still
         block any deleted/purged item from being resurrected. */
      readBackupVault().slice().reverse().forEach(function (snapshot) {
        if (!snapshot || !isPlainProduct(snapshot.product)) return;
        consider(snapshot.product, "backup vault", RECOVERY_LAYER.backupVault);
      });
      readAdminNew().forEach(function (product) {
        consider(product, "admin registry", RECOVERY_LAYER.registry);
      });
      snapshot.products.forEach(function (product) {
        consider(product, "active store", RECOVERY_LAYER.active);
      });

      /* Generic sweep helper: every key of a Storage area, one at a time.
         Catalogue-owned keys are parsed with their specific record shape;
         every other non-denied key is inspected generically. */
      var sweepArea = function (area, areaLabel) {
        var keys = [];
        try {
          for (var index = 0; index < area.length; index++) {
            var key = area.key(index);
            if (key) keys.push(key);
          }
        } catch (error) {
          return;
        }

        keys.forEach(function (key) {
          try {
            if (!isCatalogueStorageKey(key)) return;
            var raw = area.getItem(key);
            if (!raw) return;
            var first = raw.charAt(0);
            if (first !== "[" && first !== "{") return;

            /* The catalogue's own chunked keys: parse each independently
               so a broken generation still surrenders healthy chunks. */
            if (key.indexOf(STORE_CHUNK_PREFIX) === 0) {
              var parsedChunk = area === localStorage
                ? parseStoredJSON(raw, null, key)
                : parseStoredJSON(raw, null);
              var chunk = unwrapProductRows(parsedChunk);
              if (chunk) {
                chunk.forEach(function (entry) {
                  consider(entry, areaLabel + ": chunk", RECOVERY_LAYER.cache);
                });
              } else if (parsedChunk !== null && area === localStorage) {
                quarantineStoredKey(key, "invalid catalogue chunk shape");
              }
              return;
            }
            if (key === MASTER_STORAGE_KEY) {
              ingestValue(
                parseStoredJSON(raw, null, area === localStorage ? key : undefined),
                ctx,
                areaLabel + ": master key",
                0
              );
              return;
            }
            if (key === STORE_META_KEY) {
              var meta = parseStoredJSON(
                raw,
                null,
                area === localStorage ? key : undefined
              );
              if (meta && isPlainProduct(meta) && Array.isArray(meta.removed)) {
                considerRemoved(meta.removed);
              }
              return;
            }

            if (NON_CATALOGUE_STORAGE_KEYS.indexOf(key) !== -1) return;
            if (NON_CATALOGUE_KEY_PATTERN.test(key)) return;

            /* Unknown key that happens to hold product data: sweep it. */
            ingestValue(
              parseStoredJSON(raw, null, area === localStorage ? key : undefined),
              ctx,
              areaLabel + ": " + key,
              0
            );
          } catch (error) {}
        });
      };

      /* 1. Every localStorage key (chunked catalogue, legacy master,
         tombstones, and any unknown key holding product data). */
      sweepArea(localStorage, "localStorage");

      /* 2. Every sessionStorage key (tab-scoped snapshots). */
      try {
        if (typeof sessionStorage !== "undefined") sweepArea(sessionStorage, "sessionStorage");
      } catch (error) {}

      /* 3. The known Lurei IndexedDB mirror only (database lurei_catalogue,
         object store catalogue). Unrelated databases on the origin are never
         scanned, so stale products from other apps cannot leak in. */
      var listDatabases = function () {
        return new Promise(function (done) {
          try {
            if (typeof indexedDB === "undefined" || !indexedDB) { done([]); return; }
            done(["lurei_catalogue"]);
          } catch (error) {
            done([]);
          }
        });
      };

      try {
        var databaseNames = await listDatabases();
        for (var dbIndex = 0; dbIndex < databaseNames.length; dbIndex++) {
          var dbName = databaseNames[dbIndex];
          try {
            var db = await new Promise(function (resolveDb) {
              var openRequest = indexedDB.open(dbName);
              openRequest.onsuccess = function () { resolveDb(openRequest.result); };
              openRequest.onerror = function () { resolveDb(null); };
              openRequest.onblocked = function () { resolveDb(null); };
              setTimeout(function () { resolveDb(null); }, 2000);
            });
            if (!db) continue;

            var storeNames = Array.prototype.slice.call(db.objectStoreNames || [])
              .filter(function (name) { return name === "catalogue"; });
            for (var storeIndex = 0; storeIndex < storeNames.length; storeIndex++) {
              var storeName = storeNames[storeIndex];
              await new Promise(function (resolveStore) {
                try {
                  var tx = db.transaction(storeName, "readonly");
                  var cursorRequest = tx.objectStore(storeName).openCursor();
                  cursorRequest.onsuccess = function (event) {
                    var cursor = event.target.result;
                    if (!cursor) { resolveStore(); return; }
                    var recordKey = String(cursor.key === undefined ? "" : cursor.key);
                    var record = cursor.value;
                    if (recordKey !== "recycleBin" && record && typeof record === "object") {
                      var recordStamp = Number(record.updatedAt) || 0;
                      var idbRank =
                        recordKey === "master" && recordStamp > startStamp
                          ? RECOVERY_LAYER.newerMirror
                          : RECOVERY_LAYER.cache;
                      var idbLabel = "IndexedDB " + dbName + " / " + storeName;
                      if (record.payload && isPlainProduct(record.payload)) {
                        /* The known mirror record shape
                           { updatedAt, payload: { products, removed } }. */
                        var payload = record.payload;
                        if (Array.isArray(payload.products)) {
                          payload.products.forEach(function (entry) {
                            consider(entry, idbLabel, idbRank);
                          });
                        }
                        if (Array.isArray(payload.removed)) {
                          considerRemoved(payload.removed);
                        }
                      } else if (recordKey === "master") {
                        ingestValue(
                          record,
                          {
                            consider: function (entry, label) {
                              consider(entry, label, idbRank);
                            },
                            considerRemoved: considerRemoved,
                          },
                          idbLabel,
                          0
                        );
                      }
                    }
                    cursor.continue();
                  };
                  cursorRequest.onerror = function () { resolveStore(); };
                } catch (error) { resolveStore(); }
              });
            }
            try { db.close(); } catch (error) {}
          } catch (error) {}
        }
      } catch (error) {}

      /* Anything written to the live store while the asynchronous mirror
         sweep was running (IndexedDB hydration, another tab, an owner edit)
         is newer than the snapshot this sweep started from. Re-merge that
         live state at the highest priority and carry its tombstones before
         writing anything back, so a slow sweep can never clobber it. */
      var liveStamp = Number((readEnvelope() || {}).updatedAt) || 0;
      if (liveStamp > startStamp) {
        var liveNow = readStore();
        liveNow.removed.forEach(function (id) {
          var key = String(id);
          if (key) blockState.removedIds[key] = true;
        });
        considerRemoved(liveNow.removed);
        liveNow.products.forEach(function (product) {
          consider(product, "active store", RECOVERY_LAYER.live);
        });
        var surviving = [];
        var survivingRanks = [];
        merged.forEach(function (product, index) {
          if (
            blockReasonForProduct(product, blockState, {
              matchPurgeTitle: false,
              matchBinTitle: false,
            })
          ) {
            return;
          }
          surviving.push(product);
          survivingRanks.push(mergedRanks[index] || 0);
        });
        merged = surviving;
        mergedRanks = survivingRanks;
        if (liveStamp > lastWriteStamp) lastWriteStamp = liveStamp;
      }

      /* 4. Purge dummies that survived inside the live store's own
         records (seeded through consider() above) and persist them in
         the registry so no data source can ever re-seed them. */
      addToPurgeRegistry(purgedThisRun);

      /* 5. Build the authoritative payload. Products always outrank
         tombstones from older generations; only ids that exist as
         tombstones in the live store (genuine deletions) stay removed. */
      var removedSet = {};
      removedCollector.forEach(function (key) { removedSet[key] = true; });
      purgedThisRun.forEach(function (entry) {
        if (entry.id) removedSet[entry.id] = true;
      });
      merged.forEach(function (product) {
        delete removedSet[String(product.id)];
      });
      var finalRemoved = Object.keys(removedSet);

      /* 6. Write the merged catalogue back to the active layers only
         when the sweep actually changed something, so healthy stores
         are never churned pointlessly. */
      var signatureOf = function (list) {
        return list
          .map(function (product) {
            return [
              String(product.id),
              normalizeTitle(product.title),
              String(product.price),
              product.image || "",
              (product.images && product.images.join(",")) || "",
              String(product.description || ""),
              String(product.badge || ""),
              String(product.stock),
              String(product.outOfStock),
            ].join("~");
          })
          .sort()
          .join("||");
      };
      var didChange =
        purgedThisRun.length > 0 ||
        signatureOf(merged) !== signatureOf(snapshot.products) ||
        finalRemoved.join(",") !== activeRemoved.join(",");

      if (didChange) {
        try {
          writeStore({ products: merged, removed: finalRemoved });
          notify();
        } catch (error) {}
      }

      lastRecoveryReport = {
        at: new Date().toISOString(),
        recoveredCount: merged.length,
        changed: didChange,
        purgedCount: purgedThisRun.length,
        purged: purgedThisRun,
        removedCount: finalRemoved.length,
        layers: layers,
      };

      /* Every successful sweep refreshes the verified master inventory
         that writeStore() uses as a protective merge source on saves, and
         re-merges it into the permanent vault. The vault call runs on EVERY
         sweep completion (not just on change) so a freshly recovered
         catalogue is locked in even when the sweep found nothing new. */
      if (merged.length) {
        lastVerifiedInventory = merged.slice();
        try {
          var vaultCount = ensureVerifiedVault(merged, finalRemoved);
          if (vaultCount !== null) lastRecoveryReport.vaultCount = vaultCount;
        } catch (error) {}
      }

      if (merged.length || purgedThisRun.length) {
        try {
          console.groupCollapsed(
            "[Storage Recovery] " + merged.length + " owner product(s) verified" +
            (purgedThisRun.length ? ", " + purgedThisRun.length + " dummy/test row(s) purged" : "")
          );
          console.log("Sources scanned:", layers);
          if (purgedThisRun.length) console.log("Purged dummy rows:", purgedThisRun);
          console.log("Report:", lastRecoveryReport);
          console.groupEnd();
        } catch (error) {}
      }

      return merged;
    })();

    recoverFromAllStoragePromise = run;

    var releaseMemo = function () {
      if (recoverFromAllStoragePromise === run) recoverFromAllStoragePromise = null;
    };
    run.then(releaseMemo, releaseMemo);

    return run;
  };

  /* Secondary sweeps (storage events / channel messages) are debounced so
     a dashboard commit that writes one storage event per chunk coalesces
     into a single fresh sweep instead of a burst of them. */
  var secondarySweepTimer = null;
  var scheduleSecondarySweep = function () {
    clearTimeout(secondarySweepTimer);
    secondarySweepTimer = setTimeout(function () {
      secondarySweepTimer = null;
      recoverFromAllStorage().then(function () {}).catch(function () {});
    }, 500);
  };

  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("pagehide", flushIndexedDbWrite);
  }

  var catalogueChannel = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      catalogueChannel = new BroadcastChannel("lurei_catalogue_sync");
      catalogueChannel.onmessage = function () {
        setTimeout(function () {
          /* Promote a newer mirror payload into localStorage, then run a
             fresh sweep so owner products added in another tab (or in a
             dashboard that wrote straight to IndexedDB) are merged into
             this tab's catalogue and re-rendered automatically. */
          hydrateFromIndexedDb();
          scheduleSecondarySweep();
        }, 300);
      };
    }
  } catch (error) {}

  /* Wipe-guard for every save path. If the active store somehow came back
     empty or partial while a completed sweep holds a verified master
     inventory (quota wipe, browser data purge, half-written generation),
     the verified owner products are re-attached before the write is
     allowed through. The protection source is the union of every durable
     layer: the newest sweep result PLUS the permanent verified vault PLUS
     the dedicated admin-added registry — so even a browser data purge
     between sweeps cannot lose a single piece. Genuine deletions are
     honoured: any id the save carries in its tombstone list stays
     excluded, and admin deletions made through store.remove() always
     carry that tombstone. */
  var verifiedProtectionList = function () {
    var seen = {};
    var seenKey = function (product) {
      var parts = [];
      if (product.id !== null && product.id !== undefined && String(product.id) !== "") {
        parts.push(String(product.id));
      }
      var titleKey = normalizeTitle(product.title);
      if (titleKey) parts.push(titleKey);
      return parts.join("|");
    };
    var out = [];
    [
      lastVerifiedInventory,
      readVerifiedBase(),
      readAdminNew(),
    ].forEach(function (layer) {
      (Array.isArray(layer) ? layer : []).forEach(function (product) {
        if (!isPlainProduct(product)) return;
        var key = seenKey(product);
        if (!key || seen[key]) return;
        seen[key] = true;
        out.push(product);
      });
    });
    return out;
  };

  var reinforceWithVerifiedInventory = function (payload) {
    var protection = verifiedProtectionList();
    if (!protection.length) return payload;

    var blockState = makeBlockState(payload.removed);
    var presentById = {};
    var presentByTitle = {};
    payload.products.forEach(function (product) {
      var id = product.id === null || product.id === undefined ? "" : String(product.id);
      if (id) presentById[id] = true;
      var titleKey = normalizeTitle(product.title);
      if (titleKey) presentByTitle[titleKey] = true;
    });

    var missing = protection.filter(function (item) {
      if (blockReasonForProduct(item, blockState, { matchBinTitle: false })) return false;
      if (payload.removed.indexOf(String(item.id)) !== -1) return false;
      var titleKey = normalizeTitle(item.title);
      return !presentById[String(item.id)] && !(titleKey && presentByTitle[titleKey]);
    });

    if (!missing.length) return payload;

    console.warn(
      "[Catalogue] active store held only " + payload.products.length +
      " product(s); re-attaching " + missing.length +
      " verified owner product(s) before save."
    );

    return {
      version: STORE_VERSION,
      products: payload.products.concat(missing),
      removed: payload.removed.slice(),
    };
  };

  var writeStore = function (store) {
    var removed = Array.isArray(store.removed) ? store.removed.map(String) : [];
    var blockState = makeBlockState(removed);
    var cleanProducts = (Array.isArray(store.products) ? store.products : [])
      .filter(isPlainProduct)
      .map(sanitize)
      .filter(Boolean)
      .filter(isUsable)
      .filter(function (product) {
        return !blockReasonForProduct(product, blockState, {
          matchPurgeTitle: false,
          matchBinTitle: false,
        });
      });
    var payload = {
      version: STORE_VERSION,
      products: cleanProducts,
      removed: removed,
    };
    payload = reinforceWithVerifiedInventory(payload);

    /* Dual-storage write-through: every committed catalogue change also
       (1) merges any new owner products into the permanent verified vault,
       so a later wipe can always be reversed, and (2) re-derives the
       dedicated admin-added registry with its exact dateAdded stamps. */
    try { ensureVerifiedVault(payload.products, payload.removed); } catch (vaultError) {}
    try { syncAdminNewProducts(payload); } catch (adminNewError) {}

    var updatedAt = nextWriteStamp();
    var localSaved = persistLocal(payload, updatedAt);

    /* localStorage is fast and synchronous; the mirror is debounced to keep
       rapid stock/price edits responsive. A local quota failure is written to
       IndexedDB immediately so nothing is lost. */
    scheduleIndexedDbWrite(payload, updatedAt, !localSaved);

    if (catalogueChannel) {
      try {
        catalogueChannel.postMessage({ updatedAt: updatedAt });
      } catch (error) {}
    }

    return true;
  };

  /* An override only carries the fields the admin actually touched — a price
     change must not blank out the built-in image or description, so empty
     store values defer to the built-in record instead of overwriting it. */
  /* Rewrite the persisted store once if any dead image path was dropped, so the
   * corruption does not linger in localStorage across reloads. Detection reads
   * the raw payload because sanitize() has already erased the value in memory. */
  var repairStoredImages = function () {
    /* Chunked generations are written from sanitized products already; only
       the legacy monolithic payload can still carry the dead folder. */
    if (readStoreMeta()) return false;

    var parsed = readEnvelope().payload;
    var entries = Array.isArray(parsed) ? parsed : parsed && parsed.products;
    if (!Array.isArray(entries)) return false;

    var dirty = entries.some(function (entry) {
      return (
        entry &&
        typeof entry.image === "string" &&
        entry.image.trim().replace(/^\.\//, "").indexOf(DEAD_IMAGE_FOLDER) === 0
      );
    });
    if (!dirty) return false;

    try {
      writeStore(readStore());
      return true;
    } catch (error) {
      /* Storage full or blocked - the in-memory repair still applies. */
      return false;
    }
  };

  var layer = function (product, override) {
    var merged = Object.assign({}, product);
    Object.keys(override).forEach(function (key) {
      var value = override[key];
      if (value === null || value === undefined || value === "") return;
      /* An empty gallery must not blank a built-in one; only a non-empty
         array counts as a real override. */
      if (Array.isArray(value) && value.length === 0) return;
      merged[key] = value;
    });
    return merged;
  };

  /* Defaults win on identity only: the store entry is layered over the
     built-in record so a product the admin never touched still gains new
     built-in fields (image fixes, descriptions) on upgrade. */
  var resolve = function (defaults) {
    var base = Array.isArray(defaults) ? defaults : [];
    var store = readStore();
    var removed = store.removed;
    var blockState = makeBlockState(removed);
    var byId = new Map();

    /* readStore() has already filtered quarantined rows, but keep the byId
       map defensive so resolve() never revives anything through a default. */
    store.products.forEach(function (product) {
      if (!isPlainProduct(product) || isUsable(product) === false) return;
      if (blockReasonForProduct(product, blockState, { matchPurgeTitle: false })) return;
      byId.set(String(product.id), product);
    });

    var merged = [];
    var seen = new Set();

    /* Every default/Sheets row must resolve against the verified allowlist
       before it can enter the DOM. Identity/copy stay locked to the canonical
       verified record; a stored override can only change metadata. */
    base.forEach(function (rawProduct) {
      if (!isPlainProduct(rawProduct)) return;
      if (dummyReasonFor(rawProduct)) return;
      var product = sanitize(rawProduct);
      if (!product || !isUsable(product)) return;
      if (blockReasonForProduct(product, blockState, { matchBinTitle: true })) return;
      var key = String(product.id);
      if (removed.indexOf(key) !== -1) return;
      var override = byId.get(key);
      var combined = override ? sanitize(layer(product, override)) : product;
      if (!combined || !isUsable(combined)) return;
      if (blockReasonForProduct(combined, blockState, { matchBinTitle: true })) return;
      merged.push(combined);
      seen.add(key);
    });

    store.products.forEach(function (rawProduct) {
      if (!isPlainProduct(rawProduct)) return;
      var product = sanitize(rawProduct);
      if (!product || !isUsable(product)) return;
      var key = String(product.id);
      if (seen.has(key)) return;
      if (removed.indexOf(key) !== -1) return;
      if (blockReasonForProduct(product, blockState, { matchPurgeTitle: false })) return;
      merged.push(product);
      seen.add(key);
    });

    return merged;
  };

  var subscribers = [];

  var notify = function () {
    subscribers.slice().forEach(function (fn) {
      try {
        fn();
      } catch (error) {
        console.warn("[Catalogue] subscriber failed:", error && error.message);
      }
    });
  };

  /* Monotonic counter for local catalogue mutations. Every live-server load
     captures this before its request and discards any response (rows AND
     tombstones) that arrives after a newer local mutation, so a slow in-flight
     poll can never resurrect or delete something the owner just changed. */
  var catalogueMutationGeneration = 0;
  var bumpCatalogueMutationGeneration = function () {
    catalogueMutationGeneration += 1;
    return catalogueMutationGeneration;
  };

  var commit = function (store) {
    writeStore(store);
    bumpCatalogueMutationGeneration();
    notify();
    return true;
  };

  /* Every mutation goes through here so the "did the admin already change
     this product?" question is answered once. A product the admin has never
     touched has no store entry yet, so the patch seeds one — otherwise the
     built-in products would be the only ones that could not be edited. */
  var upsertOverrides = function (id, patch) {
    if (!isAddressableProductId(id)) {
      return { store: readStore(), added: false, changed: false };
    }
    var store = readStore();
    var key = String(id).trim();
    var safePatch = isPlainProduct(patch) ? patch : {};
    var index = store.products.findIndex(function (p) {
      return String(p.id) === key;
    });

    if (index === -1) {
      var seed = resolve(defaults).filter(function (p) {
        return String(p.id) === key;
      })[0];
      if (!seed) {
        seed = store.products.filter(function (p) {
          return String(p.id) === key;
        })[0];
      }
      if (!seed) {
        var canonical = verifiedRowById(key);
        if (canonical) seed = canonical;
      }
      if (!seed) return { store: store, added: false, changed: false };

      var created = sanitize({
        id: seed.id,
        title: seed.title,
        price: seed.price,
        category: seed.category,
        type: seed.type,
        image: seed.image,
        images: seed.images,
        description: seed.description,
        badge: seed.badge,
        stock: seed.stock,
        outOfStock: seed.outOfStock,
        dateAdded: seed.dateAdded,
      });
      if (!created) return { store: store, added: false, changed: false };

      var next = sanitize(Object.assign({}, created, safePatch));
      if (!next) throw new Error("Invalid product price or stock.");
      store.products.push(next);
      return { store: store, added: true, changed: true };
    }

    var updated = sanitize(Object.assign({}, store.products[index], safePatch));
    if (!updated) throw new Error("Invalid product price or stock.");
    store.products[index] = updated;
    return { store: store, added: false, changed: true };
  };

  /* The built-in ids must be taken into account as well: resolve() merges by
     id, so a new product that reused a live id would silently overwrite an
     existing piece instead of joining the catalogue. */
  var nextId = function () {
    /* Verified catalogue ids run 1..52, so a fresh catalogue always starts
       admin-created ids at 53 even if defaults have not been loaded yet. */
    var highest = 52;

    var consider = function (value) {
      var num = toNumber(value);
      if (num !== null && num > highest) highest = Math.floor(num);
    };

    resolve(defaults).forEach(function (product) {
      consider(product.id);
    });

    /* Never recycle an id that still belongs to a tombstone, a binned piece,
       a permanently purged row or the permanent vault: a new publish must not
       overwrite an old Sheets row or collide with the recycle-bin restore. */
    var idHistory = readStore();
    idHistory.removed.forEach(consider);
    var idBlocks = makeBlockState(idHistory.removed);
    Object.keys(idBlocks.ids).forEach(consider);
    Object.keys(idBlocks.binIds).forEach(consider);
    readVerifiedBase().forEach(function (product) {
      consider(product.id);
    });

    return highest + 1;
  };

  /* ------------------------------------------------------------------ *
   * Store API
   * ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ *
   * Immutable backup vault + live sync queue
   * ------------------------------------------------------------------ *
   * Every mutation records a local snapshot FIRST (append-only key
   * lurei_backup_vault, never pruned by sync/cleanup/reset), mutates the
   * local store, then queues a live-sync entry. The only exception is an
   * explicit admin Permanent Delete via deleteBackupSnapshot(), which removes
   * one server snapshot first and then that local vault entry. The queue is drained in
   * order: each entry records its snapshot on the server vault, applies the
   * write (updateProduct with idempotent addProduct fallback, deleteProduct
   * for removals), and re-reads the persisted row via verifyProduct.
   * ------------------------------------------------------------------ */
  var cloneProductForBackup = function (product) {
    try {
      return JSON.parse(JSON.stringify(product));
    } catch (error) {
      return Object.assign({}, product);
    }
  };

  var readBackupVault = function () {
    try {
      var parsed = JSON.parse(localStorage.getItem(BACKUP_VAULT_STORAGE_KEY) || "[]");
      return Array.isArray(parsed) ? parsed.filter(function (entry) {
        return entry && typeof entry === "object" && !Array.isArray(entry);
      }) : [];
    } catch (error) {
      return [];
    }
  };

  var makeQueueId = function () {
    return "q-" + Date.now() + "-" + String(Math.floor(100000 + Math.random() * 900000));
  };

  /* Normalizes and repairs persisted queue entries: older builds could drop
     the queueId or leave attempts at 0 after an interrupted sync. Malformed
     entries (no productId/snapshotId) are discarded instead of blocking every
     later entry in the queue forever, and duplicate purge entries are folded
     into the first one. */
  var readSyncQueue = function () {
    var parsed;
    try {
      parsed = JSON.parse(localStorage.getItem(SYNC_QUEUE_STORAGE_KEY) || "[]");
    } catch (error) {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    var normalized = [];
    var seenPurge = {};
    var changed = false;
    parsed.forEach(function (raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        changed = true;
        return;
      }
      var action = String(raw.action || "update").trim().toLowerCase() || "update";
      var productId = String(raw.productId === null || raw.productId === undefined ? "" : raw.productId).trim();
      var snapshotId = String(raw.snapshotId === null || raw.snapshotId === undefined ? "" : raw.snapshotId).trim();
      var isPurge = action === "purge" || action === "delete-backup" || action === "deletebackup";
      if (isPurge && !productId && !snapshotId) {
        changed = true;
        return;
      }
      if (!isPurge && !productId) {
        changed = true;
        return;
      }
      var queueId = String(raw.queueId || "").trim();
      if (!queueId) {
        queueId = makeQueueId();
        changed = true;
      }
      if (queueId !== raw.queueId) changed = true;
      if (productId !== raw.productId) changed = true;
      if (snapshotId !== raw.snapshotId) changed = true;
      if (action !== raw.action) changed = true;
      if (isPurge) {
        var purgeKey = (productId || "") + "|" + (snapshotId || "");
        if (seenPurge[purgeKey]) {
          changed = true;
          return;
        }
        seenPurge[purgeKey] = true;
      }
      var attempts = Number(raw.attempts);
      if (!isFinite(attempts) || attempts < 0) {
        attempts = 0;
        changed = true;
      }
      var entry = Object.assign({}, raw, {
        queueId: queueId,
        productId: productId,
        action: action,
        snapshotId: snapshotId,
        createdAt: raw.createdAt || new Date().toISOString(),
        attempts: attempts,
        lastError: String(raw.lastError || ""),
      });
      if (entry.productTitle !== undefined) entry.productTitle = String(entry.productTitle || "");
      if (entry.source !== undefined) entry.source = String(entry.source || "");
      normalized.push(entry);
    });
    if (changed) {
      try {
        localStorage.setItem(SYNC_QUEUE_STORAGE_KEY, JSON.stringify(normalized));
      } catch (error) {}
    }
    return normalized;
  };

  var readSyncStatus = function () {
    try {
      var parsed = JSON.parse(localStorage.getItem(SYNC_STATUS_STORAGE_KEY) || "null");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return Object.assign({ state: "idle", message: "", pending: readSyncQueue().length }, parsed);
      }
    } catch (error) {}
    return { state: "idle", message: "", pending: readSyncQueue().length };
  };

  var emitSyncStatus = function (status) {
    try {
      if (typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("lurei-sync-status", { detail: status }));
      }
    } catch (error) {}
  };

  var writeSyncStatus = function (state, message, extra) {
    var status = Object.assign(
      {
        state: state,
        message: String(message || ""),
        updatedAt: new Date().toISOString(),
        pending: readSyncQueue().length,
      },
      extra || {}
    );
    try {
      localStorage.setItem(SYNC_STATUS_STORAGE_KEY, JSON.stringify(status));
    } catch (error) {}
    emitSyncStatus(status);
    return status;
  };

  var makeSnapshotId = function () {
    return "BK-" + Date.now() + "-" + String(Math.floor(100000 + Math.random() * 900000));
  };

  var stripDataUrlsFromProduct = function (product) {
    var clone = cloneProductForBackup(product);
    Object.keys(clone || {}).forEach(function (key) {
      var value = clone[key];
      if (typeof value === "string" && /^data:image\//i.test(value.trim())) clone[key] = "";
      if (Array.isArray(value)) {
        clone[key] = value.filter(function (item) {
          return !(typeof item === "string" && /^data:image\//i.test(item.trim()));
        });
      }
    });
    return clone;
  };

  /* Full snapshots live in memory for the whole session even if localStorage
     is full. The sync queue can therefore always send the complete image to
     the server, while the local Storage Vault keeps a compact metadata copy. */
  var transientBackupSnapshots = {};
  var transientBackupOrder = [];

  var rememberTransientBackup = function (snapshot) {
    var id = String((snapshot && snapshot.snapshotId) || "").trim();
    if (!id) return;
    if (!Object.prototype.hasOwnProperty.call(transientBackupSnapshots, id)) {
      transientBackupOrder.push(id);
    }
    transientBackupSnapshots[id] = cloneProductForBackup(snapshot);
  };

  var mergeSnapshotWithTransient = function (snapshot) {
    if (!snapshot) return snapshot;
    var id = String(snapshot.snapshotId || "").trim();
    var full = id ? transientBackupSnapshots[id] : null;
    if (!full) return snapshot;
    var merged = Object.assign({}, snapshot, {
      product: cloneProductForBackup(full.product),
      imagesOmitted: false,
    });
    return merged;
  };

  /* Append-only local backup snapshot. Never throws for quota/storage
     pressure: the mutation must still publish, and the complete snapshot is
     retained in memory while the server Product Backups tab receives the
     authoritative copy during live sync. */
  var recordLocalBackupSnapshot = function (product, action, meta) {
    if (!product || typeof product !== "object" || Array.isArray(product)) {
      throw new Error("Cannot back up an empty product record.");
    }
    var snapshot = Object.assign(
      {
        snapshotId: makeSnapshotId(),
        timestamp: new Date().toISOString(),
        action: String(action || "snapshot"),
        productId: product.id !== undefined && product.id !== null ? String(product.id) : "",
        productTitle: String(product.title || ""),
        product: cloneProductForBackup(product),
        actor: "admin",
        schemaVersion: BACKUP_SCHEMA_VERSION,
      },
      meta && typeof meta === "object" ? meta : {}
    );
    snapshot.snapshotId = String(snapshot.snapshotId || makeSnapshotId());
    rememberTransientBackup(snapshot);
    var vault = readBackupVault();
    try {
      vault.push(cloneProductForBackup(snapshot));
      localStorage.setItem(BACKUP_VAULT_STORAGE_KEY, JSON.stringify(vault));
      return snapshot;
    } catch (quotaError) {
      /* Quota fallback: keep the immutable snapshot metadata/fields, drop
         oversized Base64 photos from the local copy only. The full copy is
         already in transientBackupSnapshots for sync + restore this session. */
      var stored = cloneProductForBackup(snapshot);
      stored.product = stripDataUrlsFromProduct(stored.product);
      stored.imagesOmitted = true;
      try {
        vault[vault.length - 1] = stored;
        localStorage.setItem(BACKUP_VAULT_STORAGE_KEY, JSON.stringify(vault));
        return stored;
      } catch (retryError) {
        try {
          stored.metadataOnly = true;
          var p = stored.product || {};
          stored.product = {
            id: p.id,
            title: p.title,
            price: p.price,
            category: p.category,
            type: p.type,
            image: "",
            images: [],
            description: "",
            badge: "",
            stock: p.stock,
            outOfStock: p.outOfStock,
            dateAdded: p.dateAdded,
          };
          vault[vault.length - 1] = stored;
          localStorage.setItem(BACKUP_VAULT_STORAGE_KEY, JSON.stringify(vault));
        } catch (finalError) {
          /* localStorage is completely unavailable; the in-memory snapshot
             still reaches the server Product Backups tab on live sync. */
        }
        return stored;
      }
    }
  };

  var findBackupSnapshot = function (snapshotId) {
    var key = String(snapshotId === null || snapshotId === undefined ? "" : snapshotId).trim();
    if (!key) return null;
    var vault = readBackupVault();
    for (var i = vault.length - 1; i >= 0; i--) {
      if (String(vault[i].snapshotId) === key) return mergeSnapshotWithTransient(vault[i]);
    }
    var transient = transientBackupSnapshots[key];
    return transient ? cloneProductForBackup(transient) : null;
  };

  var listBackupSnapshots = function () {
    var vault = readBackupVault();
    var seen = {};
    var combined = [];
    vault.forEach(function (entry) {
      var id = String((entry && entry.snapshotId) || "").trim();
      if (!id || seen[id]) return;
      seen[id] = true;
      combined.push(mergeSnapshotWithTransient(entry));
    });
    transientBackupOrder.forEach(function (id) {
      if (!id || seen[id]) return;
      var full = transientBackupSnapshots[id];
      if (!full) return;
      seen[id] = true;
      combined.push(cloneProductForBackup(full));
    });
    return combined.reverse();
  };

  var writeSyncQueue = function (queue) {
    try {
      localStorage.setItem(SYNC_QUEUE_STORAGE_KEY, JSON.stringify(Array.isArray(queue) ? queue : []));
      return true;
    } catch (error) {
      return false;
    }
  };

  var queuePendingSync = function (productId, action, snapshotId, extra) {
    var queue = readSyncQueue();
    var normalizedAction = String(action || "update").trim().toLowerCase() || "update";
    var normalizedProductId = String(productId === null || productId === undefined ? "" : productId).trim();
    var normalizedSnapshotId = String(snapshotId || "").trim();
    var isPurge = normalizedAction === "purge" || normalizedAction === "delete-backup" || normalizedAction === "deletebackup";
    if (isPurge) {
      var existingPurge = null;
      queue.some(function (existing) {
        if (!existing) return false;
        var existingAction = String(existing.action || "").trim().toLowerCase();
        var existingIsPurge = existingAction === "purge" || existingAction === "delete-backup" || existingAction === "deletebackup";
        if (!existingIsPurge) return false;
        if (
          String(existing.productId || "").trim() === normalizedProductId &&
          String(existing.snapshotId || "").trim() === normalizedSnapshotId
        ) {
          existingPurge = existing;
          return true;
        }
        return false;
      });
      if (existingPurge) {
        var extraFields = extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {};
        if (extraFields.productTitle && !existingPurge.productTitle) {
          existingPurge.productTitle = String(extraFields.productTitle);
          writeSyncQueue(queue);
        }
        writeSyncStatus("pending", "Saved locally — syncing in background (" + queue.length + " pending).", {
          pending: queue.length,
        });
        return existingPurge;
      }
    }
    var entry = Object.assign(
      {
        queueId: makeQueueId(),
        productId: normalizedProductId,
        action: normalizedAction,
        snapshotId: normalizedSnapshotId,
        createdAt: new Date().toISOString(),
        attempts: 0,
        lastError: "",
      },
      extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}
    );
    queue.push(entry);
    writeSyncQueue(queue);
    writeSyncStatus("pending", "Saved locally — syncing in background (" + queue.length + " pending).", {
      pending: queue.length,
    });
    return entry;
  };

  var clearQueueEntry = function (queueId) {
    var queue = readSyncQueue().filter(function (entry) {
      return String(entry.queueId) !== String(queueId);
    });
    writeSyncQueue(queue);
    return queue;
  };

  /* Counts an attempt BEFORE the server call starts, so a sync interrupted by
     navigation/timeout still shows a real attempt count instead of staying
     stuck at 0 forever. */
  var bumpQueueEntryAttempt = function (queueId) {
    var queue = readSyncQueue().map(function (entry) {
      if (String(entry.queueId) !== String(queueId)) return entry;
      return Object.assign({}, entry, {
        attempts: (Number(entry.attempts) || 0) + 1,
        lastAttemptAt: new Date().toISOString(),
      });
    });
    writeSyncQueue(queue);
    return queue;
  };

  var markQueueEntryError = function (queueId, message) {
    var queue = readSyncQueue().map(function (entry) {
      if (String(entry.queueId) !== String(queueId)) return entry;
      return Object.assign({}, entry, {
        lastError: String(message || ""),
      });
    });
    writeSyncQueue(queue);
    return queue;
  };

  var findProductForSync = function (id) {
    var key = String(id === null || id === undefined ? "" : id).trim();
    if (!key) return null;
    var resolved = resolve(defaults);
    for (var i = 0; i < resolved.length; i++) {
      if (String(resolved[i].id) === key) return resolved[i];
    }
    var raw = readStore();
    for (var j = 0; j < raw.products.length; j++) {
      if (String(raw.products[j].id) === key) return raw.products[j];
    }
    return findProductRecord(key);
  };

  var buildServerProductPayload = function (product) {
    var primary = sanitizeImage(product && product.image ? product.image : "");
    var gallery = sanitizeImages(product && product.images ? product.images : []);
    if (primary && gallery.indexOf(primary) === -1) gallery.unshift(primary);
    if (!primary) primary = gallery[0] || "";
    if (primary && gallery.indexOf(primary) === -1) gallery.unshift(primary);
    return {
      id: String(product.id),
      title: product.title,
      price: product.price,
      category: product.category || "",
      type: product.type || "",
      image: primary,
      images: gallery,
      description: product.description || "",
      badge: product.badge || "",
      stock: product.stock === undefined ? null : product.stock,
      outOfStock: product.outOfStock === true,
      dateAdded: product.dateAdded || new Date().toISOString(),
    };
  };

  var isLiveBackendConfigured = function () {
    var backend = window.LureiBackend;
    return !!(backend && typeof backend.isConfigured === "function" && backend.isConfigured());
  };

  var requireLiveBackend = function () {
    var backend = window.LureiBackend;
    if (!isLiveBackendConfigured() || !backend) {
      throw new Error(
        "Live Google Apps Script backend is not configured; change saved in the backup vault and queued for sync."
      );
    }
    return backend;
  };

  var normalizedCompareText = function (value) {
    return String(value === null || value === undefined ? "" : value).trim().toLowerCase();
  };

  var verifyLiveProductMatches = async function (product, payload) {
    var backend = requireLiveBackend();
    if (typeof backend.verifyProduct !== "function") {
      throw new Error("Live server does not support verifyProduct; cannot confirm persistence.");
    }
    var response = await backend.verifyProduct(String(product.id));
    var live = response && response.product ? response.product : null;
    if (!live) {
      throw new Error("Live server verification returned no product for id " + product.id + ".");
    }
    var mismatches = [];
    if (normalizedCompareText(live.title) !== normalizedCompareText(payload.title)) mismatches.push("title");
    if (normalizedCompareText(live.type) !== normalizedCompareText(payload.type)) mismatches.push("type");
    if (normalizedCompareText(live.category) !== normalizedCompareText(payload.category)) mismatches.push("category");
    if (Math.round(Number(live.price) * 100) !== Math.round(Number(payload.price) * 100)) mismatches.push("price");
    var liveStock = live.stock === "" || live.stock === undefined ? null : live.stock;
    var wantStock = payload.stock === "" || payload.stock === undefined ? null : payload.stock;
    if (String(liveStock) !== String(wantStock)) mismatches.push("stock");
    if ((live.outOfStock === true) !== (payload.outOfStock === true)) mismatches.push("outOfStock");
    if (normalizedCompareText(live.description) !== normalizedCompareText(payload.description)) mismatches.push("description");
    if (normalizedCompareText(live.badge) !== normalizedCompareText(payload.badge)) mismatches.push("badge");
    if (payload.image) {
      var wantedImage = normalizedCompareText(payload.image);
      var liveImage = normalizedCompareText(live.image);
      if (!liveImage) {
        mismatches.push("image");
      } else if (liveImage !== wantedImage) {
        var payloadWasDataUrl = /^data:image\//i.test(String(payload.image).trim());
        var liveIsHostedHttps = /^https:\/\//i.test(String(live.image).trim());
        if (!(payloadWasDataUrl && liveIsHostedHttps)) mismatches.push("image");
      }
    }
    if (mismatches.length) {
      throw new Error(
        "Live server verification mismatch for product #" + product.id + " (" + mismatches.join(", ") + ")."
      );
    }
    return live;
  };

  var verifyLiveProductAbsent = async function (productId) {
    var backend = requireLiveBackend();
    if (typeof backend.verifyProduct !== "function") return;
    try {
      var response = await backend.verifyProduct(String(productId));
      if (response && response.product) {
        throw new Error("Product #" + productId + " still exists on the live server after delete.");
      }
    } catch (error) {
      var message = String((error && error.message) || error || "");
      if (/No product with id/i.test(message)) return;
      throw error;
    }
  };

  var snapshotForServerPayload = function (snapshot, productId) {
    if (!snapshot || typeof snapshot !== "object") return null;
    var product =
      snapshot.product && typeof snapshot.product === "object" && !Array.isArray(snapshot.product)
        ? cloneProductForBackup(snapshot.product)
        : null;
    if (!product) return null;
    var id = String(snapshot.productId || product.id || productId || "").trim();
    if (!id) return null;
    return {
      snapshotId: String(snapshot.snapshotId || "").trim(),
      timestamp: snapshot.timestamp || new Date().toISOString(),
      action: String(snapshot.action || "snapshot"),
      productId: id,
      productTitle: String(snapshot.productTitle || product.title || "").trim(),
      product: product,
      actor: snapshot.actor || "admin",
      schemaVersion: snapshot.schemaVersion || BACKUP_SCHEMA_VERSION,
    };
  };

  var fallbackServerBackupIfNeeded = async function (backend, snapshotPayload, mutationResponse) {
    if (!snapshotPayload) return;
    var hasBackupKey = false;
    var hasBackupErrorKey = false;
    if (mutationResponse && typeof mutationResponse === "object") {
      hasBackupKey = Object.prototype.hasOwnProperty.call(mutationResponse, "backup");
      hasBackupErrorKey = Object.prototype.hasOwnProperty.call(mutationResponse, "backupError");
      var backup = mutationResponse.backup;
      var backupError = String(mutationResponse.backupError || "").trim();
      /* Server already stored the snapshot explicitly. */
      if (backup && !backupError) return;
      /* Non-empty backupError means the mutation committed but the snapshot
         failed: retry recordProductBackup below. An explicit empty
         backupError/backup key otherwise means the server handled it. */
      if (!backupError && (hasBackupKey || hasBackupErrorKey)) return;
    }
    if (typeof backend.recordProductBackup !== "function") return;
    try {
      await backend.recordProductBackup(snapshotPayload);
    } catch (backupError) {
      /* Backup fallback must never mask an already-committed main mutation. */
    }
  };

  var adoptVerifiedServerProduct = function (liveProduct, fallbackProduct) {
    var clean = sanitize(liveProduct);
    if (!clean || !isUsable(clean)) return null;
    var key = String(clean.id);
    var existing = fallbackProduct || findProductForSync(key);
    if (existing) {
      if (!clean.image) {
        var previousImage = sanitizeImage(existing.image);
        if (previousImage) clean.image = previousImage;
      }
      if (!Array.isArray(clean.images) || !clean.images.length) {
        var previousGallery = sanitizeImages(existing.images);
        if (clean.image && previousGallery.indexOf(clean.image) === -1) previousGallery.unshift(clean.image);
        if (previousGallery.length) clean.images = previousGallery;
      }
      if (!clean.image && clean.images.length) clean.image = clean.images[0];
    }
    var next = readStore();
    var replaced = false;
    next.products = next.products.map(function (item) {
      if (String(item.id) === key) {
        replaced = true;
        return clean;
      }
      return item;
    });
    if (!replaced) next.products.push(clean);
    commit(next);
    return clean;
  };

  var reconcileLiveProducts = function (liveList) {
    var liveProducts = Array.isArray(liveList) ? liveList : [];
    if (!liveProducts.length) return { updated: 0, added: 0, skipped: 0 };
    var pendingIds = {};
    readSyncQueue().forEach(function (entry) {
      var id = String(entry && entry.productId !== undefined && entry.productId !== null ? entry.productId : "").trim();
      if (id) pendingIds[id] = true;
    });
    var incomingById = {};
    var order = [];
    liveProducts.forEach(function (raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      var id = String(raw.id !== undefined && raw.id !== null ? raw.id : "").trim();
      if (!id || pendingIds[id] || Object.prototype.hasOwnProperty.call(incomingById, id)) return;
      var clean = sanitize(raw);
      if (!clean || !isUsable(clean)) return;
      incomingById[id] = clean;
      order.push(id);
    });
    if (!order.length) return { updated: 0, added: 0, skipped: 0 };
    var next = readStore();
    var changed = false;
    var updatedCount = 0;
    var addedCount = 0;
    var known = {};
    next.products = next.products.map(function (item) {
      var id = String(item && item.id !== undefined && item.id !== null ? item.id : "").trim();
      if (!id) return item;
      known[id] = true;
      if (!Object.prototype.hasOwnProperty.call(incomingById, id)) return item;
      var incoming = incomingById[id];
      var merged = Object.assign({}, item, incoming);
      if (!incoming.image && !(Array.isArray(incoming.images) && incoming.images.length)) {
        var previousImage = sanitizeImage(item.image);
        var previousGallery = sanitizeImages(item.images);
        if (previousImage) merged.image = previousImage;
        if (previousGallery.length) merged.images = previousGallery;
      }
      var cleanMerged = sanitize(merged);
      if (!cleanMerged || !isUsable(cleanMerged)) return item;
      if (JSON.stringify(cleanMerged) !== JSON.stringify(sanitize(item))) {
        changed = true;
        updatedCount++;
        return cleanMerged;
      }
      return item;
    });
    order.forEach(function (id) {
      if (known[id]) return;
      if (typeof isAdminProductId === "function" && !isAdminProductId(id)) return;
      next.products.push(sanitize(incomingById[id]));
      changed = true;
      addedCount++;
    });
    if (changed) commit(next);
    return { updated: updatedCount, added: addedCount, skipped: 0 };
  };

  var syncEntryToServer = async function (entry) {
    var backend = requireLiveBackend();
    var productId = String(entry.productId || "").trim();
    var action = String(entry.action || "").trim().toLowerCase();
    var snapshotId = String(entry.snapshotId || "").trim();
    if (action === "purge" || action === "delete-backup" || action === "deletebackup") {
      if (typeof backend.deleteProductBackup !== "function") {
        throw new Error("Live server does not support deleteProductBackup.");
      }
      if (!productId && !snapshotId) {
        throw new Error("Purge queue entry has no snapshot or product id.");
      }
      var purgeResponse = await backend.deleteProductBackup(
        snapshotId,
        productId,
        String(entry.productTitle || "")
      );
      return {
        purged: true,
        productId: productId || (purgeResponse && purgeResponse.productId) || "",
        snapshotId: snapshotId,
        response: purgeResponse,
      };
    }
    if (!productId) throw new Error("Sync queue entry has no product id.");
    var snapshot = snapshotId ? findBackupSnapshot(snapshotId) : null;
    if (!snapshot) {
      var fallbackProduct = findProductForSync(productId);
      if (fallbackProduct) {
        snapshot = recordLocalBackupSnapshot(fallbackProduct, action || "snapshot", {
          source: "sync-recovery",
        });
        entry.snapshotId = snapshot.snapshotId;
      }
    }
    var snapshotPayload = snapshotForServerPayload(snapshot, productId);
    if (action === "remove") {
      if (typeof backend.deleteProduct !== "function") {
        throw new Error("Live server does not support deleteProduct.");
      }
      var deleteResponse = await backend.deleteProduct(productId, snapshotPayload);
      await fallbackServerBackupIfNeeded(backend, snapshotPayload, deleteResponse);
      return { removed: true, productId: productId };
    }
    var current = findProductForSync(productId);
    if (!current) {
      /* The product was removed again after this entry was queued; the later
         remove entry will delete it live. Do not resurrect it here. */
      return { skipped: true, productId: productId };
    }
    var payload = buildServerProductPayload(current);
    if (action === "restore") {
      /* Restore is its own admin mutation: it atomically re-upserts the live
         Products row and clears that id's server tombstone. It must never
         fall back to addProduct/updateProduct (those reject tombstoned ids). */
      if (typeof backend.restoreProduct !== "function") {
        throw new Error("Live server does not support restoreProduct.");
      }
      var restoreResponse = await backend.restoreProduct(payload, snapshotPayload);
      await fallbackServerBackupIfNeeded(backend, snapshotPayload, restoreResponse);
      var restoredLive =
        (restoreResponse && restoreResponse.product) ||
        (restoreResponse && restoreResponse.restored && restoreResponse.restored.product) ||
        null;
      if (restoredLive) adoptVerifiedServerProduct(restoredLive, current);
      return { product: restoredLive || current, productId: productId };
    }
    var mutationResponse = null;
    if (action === "add") {
      if (typeof backend.addProduct !== "function") throw new Error("Live server does not support addProduct.");
      mutationResponse = await backend.addProduct(payload, snapshotPayload);
    } else {
      if (typeof backend.updateProduct !== "function") throw new Error("Live server does not support updateProduct.");
      try {
        mutationResponse = await backend.updateProduct(payload, snapshotPayload);
      } catch (updateError) {
        var message = String((updateError && updateError.message) || updateError || "");
        if (!/No product with id/i.test(message)) throw updateError;
        if (typeof backend.addProduct !== "function") throw updateError;
        mutationResponse = await backend.addProduct(payload, snapshotPayload);
      }
    }
    await fallbackServerBackupIfNeeded(backend, snapshotPayload, mutationResponse);
    var live = mutationResponse && mutationResponse.product ? mutationResponse.product : null;
    if (live) adoptVerifiedServerProduct(live, current);
    return { product: live || current, productId: productId };
  };

  var backgroundRetryTimer = null;
  var backgroundRetryDelayMs = 4000;
  var resetBackgroundRetry = function () {
    if (backgroundRetryTimer) clearTimeout(backgroundRetryTimer);
    backgroundRetryTimer = null;
    backgroundRetryDelayMs = 4000;
  };
  var armBackgroundRetry = function () {
    if (backgroundRetryTimer) return;
    if (!readSyncQueue().length) return;
    var delay = backgroundRetryDelayMs;
    backgroundRetryDelayMs = Math.min(30000, Math.round(backgroundRetryDelayMs * 1.6));
    backgroundRetryTimer = setTimeout(function () {
      backgroundRetryTimer = null;
      if (!readSyncQueue().length) return;
      schedulePendingSync();
    }, delay);
  };

  var reconcilePendingLocked_ = async function () {
    var queue = readSyncQueue();
    if (!queue.length) {
      resetBackgroundRetry();
      var currentStatus = readSyncStatus();
      if (currentStatus.state !== "synced" || Number(currentStatus.pending) !== 0) {
        writeSyncStatus("synced", "All catalogue changes are synced to the live server.", {
          pending: 0,
          lastError: "",
          failedProductId: "",
        });
      }
      return { ok: true, synced: 0, pending: 0 };
    }
    if (!readAdminToken()) {
      writeSyncStatus(
        "pending",
        "Saved locally — admin sign-in required to sync changes to the live server.",
        { pending: queue.length }
      );
      armBackgroundRetry();
      return { ok: true, synced: 0, pending: queue.length, needsAuth: true };
    }
    writeSyncStatus("syncing", "Syncing " + queue.length + " change(s) to the live server...", {
      pending: queue.length,
    });
    var synced = 0;
    var failure = null;
    var failedEntry = null;
    while (true) {
      var remaining = readSyncQueue();
      if (!remaining.length) break;
      var entry = remaining[0];
      try {
        bumpQueueEntryAttempt(entry.queueId);
        await syncEntryToServer(entry);
        clearQueueEntry(entry.queueId);
        synced++;
      } catch (error) {
        failure = error;
        failedEntry = entry;
        var errorMessage = String((error && error.message) || error || "Live sync failed.");
        markQueueEntryError(entry.queueId, errorMessage);
        break;
      }
    }
    var pending = readSyncQueue().length;
    if (failure) {
      var message = String((failure && failure.message) || failure || "Live sync failed.");
      var label =
        failedEntry && failedEntry.productId
          ? "product #" + failedEntry.productId
          : failedEntry && failedEntry.action === "purge"
            ? "snapshot purge"
            : "change";
      writeSyncStatus(
        "error",
        "Saved locally — live server sync for " + label + " is queued for automatic retry (" + message + ").",
        { pending: pending, lastError: message, failedProductId: failedEntry ? failedEntry.productId : "" }
      );
      armBackgroundRetry();
      return {
        ok: false,
        synced: synced,
        pending: pending,
        error: message,
        failedProductId: failedEntry ? String(failedEntry.productId || "") : "",
      };
    }
    resetBackgroundRetry();
    writeSyncStatus("synced", "All catalogue changes are synced to the live server.", {
      pending: 0,
      lastError: "",
      failedProductId: "",
    });
    return { ok: true, synced: synced, pending: 0 };
  };

  var reconcileChain = Promise.resolve();
  var reconcilePendingCatalogue = function () {
    var run = function () {
      return reconcilePendingLocked_();
    };
    var next = reconcileChain.then(run, run);
    reconcileChain = next.catch(function () {});
    return next;
  };

  var schedulePendingSync = function () {
    try {
      if (backgroundRetryTimer) {
        clearTimeout(backgroundRetryTimer);
        backgroundRetryTimer = null;
      }
      if (!readSyncQueue().length) {
        return Promise.resolve({ ok: true, synced: 0, pending: 0 });
      }
      if (!readAdminToken()) {
        writeSyncStatus(
          "pending",
          "Saved locally — admin sign-in required to sync changes to the live server.",
          { pending: readSyncQueue().length }
        );
        armBackgroundRetry();
        return Promise.resolve({ ok: true, synced: 0, pending: readSyncQueue().length, needsAuth: true });
      }
      var pendingPromise = reconcilePendingCatalogue();
      if (pendingPromise && typeof pendingPromise.catch === "function") {
        pendingPromise.catch(function () {});
      }
      return pendingPromise;
    } catch (error) {
      armBackgroundRetry();
      return Promise.resolve({ ok: false, pending: readSyncQueue().length, error: String(error && error.message || error) });
    }
  };

  var clearPurgeRegistryForRestore = function (product) {
    try {
      var key = String(product.id === null || product.id === undefined ? "" : product.id).trim();
      var titleKey = normalizeTitle(product.title);
      var stored = readPurgeRegistry().filter(function (entry) {
        var entryId = productIdKey(entry.id);
        var entryTitle = normalizeTitle(entry.title);
        if (key && entryId === key) return false;
        if (titleKey && entryTitle === titleKey) return false;
        return true;
      });
      writeFlag(PURGE_STORAGE_KEY, JSON.stringify(stored));
    } catch (error) {}
  };

  var storeLocalRestoredProduct = function (product, options) {
    var clean = sanitize(product);
    if (!clean || !isUsable(clean)) {
      throw new Error("Restored product is invalid or incomplete.");
    }
    var key = String(clean.id);
    var opts = options || {};
    if (opts.clearPurge !== false) clearPurgeRegistryForRestore(clean);
    var next = readStore();
    next.removed = next.removed.filter(function (entry) {
      return String(entry) !== key;
    });
    var replaced = false;
    next.products = next.products.map(function (existing) {
      if (String(existing.id) === key) {
        replaced = true;
        return clean;
      }
      return existing;
    });
    if (!replaced) next.products.push(clean);
    removeFromRecycleBin([key]);
    if (opts.snapshotId) {
      /* restoring from a backup snapshot also clears any queued remove so the
         immediate push/reconcile can succeed deterministically. */
      var queue = readSyncQueue().filter(function (entry) {
        return String(entry.productId) !== key;
      });
      writeSyncQueue(queue);
    }
    commit(next);
    return clean;
  };

  /* Extract product tombstone ids from either the catalogue meta envelope
     (deletedIds / tombstones) or a bare id list. Order tombstones are ignored
     here; product ids are trimmed to match the store's key form. */
  var serverDeletedIdList = function (metaOrIds) {
    var out = [];
    var seen = {};
    var add = function (value) {
      var key = String(value === null || value === undefined ? "" : value).trim();
      if (!key || seen[key]) return;
      seen[key] = true;
      out.push(key);
    };
    if (Array.isArray(metaOrIds)) {
      metaOrIds.forEach(add);
      return out;
    }
    if (!metaOrIds || typeof metaOrIds !== "object") return out;
    if (Array.isArray(metaOrIds.deletedIds)) metaOrIds.deletedIds.forEach(add);
    if (Array.isArray(metaOrIds.tombstones)) {
      metaOrIds.tombstones.forEach(function (entry) {
        if (typeof entry === "string" || typeof entry === "number") {
          add(entry);
          return;
        }
        if (!entry || typeof entry !== "object") return;
        var type = String(entry.type || "").trim().toLowerCase();
        if (type && type !== "product" && type !== "products") return;
        add(
          entry.recordId !== undefined ? entry.recordId :
            entry.id !== undefined ? entry.id :
              entry.productId !== undefined ? entry.productId :
                entry.product_id
        );
      });
    }
    return out;
  };

  /* Applies server-authoritative product tombstones to the local catalogue.
     A product deleted on the live server (from another device or another tab)
     is backed up into Storage Vault FIRST, moved to the Recycle Bin, removed
     from the active store, and added to `removed` so defaults / cached rows /
     Sheets refreshes can never resurrect it. Ids with a pending local `restore`
     or `add` queue entry are left untouched because that local mutation is
     newer than the server response being applied. */
  var applyServerTombstones = function (metaOrIds) {
    var ids = serverDeletedIdList(metaOrIds);
    if (!ids.length) return { removed: [], skipped: [] };
    var pendingActionById = {};
    readSyncQueue().forEach(function (entry) {
      var id = String(entry.productId === null || entry.productId === undefined ? "" : entry.productId).trim();
      if (!id) return;
      pendingActionById[id] = String(entry.action || "").trim().toLowerCase();
    });
    var next = readStore();
    var applied = [];
    var skipped = [];
    var dirty = false;
    ids.forEach(function (id) {
      var pendingAction = pendingActionById[id] || "";
      if (pendingAction === "restore" || pendingAction === "add") {
        skipped.push(id);
        return;
      }
      var alreadyRemoved = next.removed.indexOf(id) !== -1;
      if (alreadyRemoved) {
        /* The server repeats every tombstone on each poll. Do not snapshot
           the same deleted piece again on every refresh; just make sure a
           lingering active copy is gone and report the id so the caller can
           prune its in-memory defaults. */
        var lingering = next.products.some(function (product) {
          return String(product.id) === id;
        });
        if (lingering) {
          next.products = next.products.filter(function (product) {
            return String(product.id) !== id;
          });
          dirty = true;
        }
        applied.push(id);
        return;
      }
      var victim = findProductForSync(id);
      if (!victim) {
        victim = next.products.filter(function (product) {
          return String(product.id) === id;
        })[0] || null;
      }
      if (victim) {
        try {
          recordLocalBackupSnapshot(victim, "server-tombstone", {
            source: "server-sync",
            productId: id,
          });
        } catch (backupError) {
          /* The recycle-bin copy below is itself a durable backup; a quota
             failure must not leave a server-deleted row visible. */
        }
        next.products = next.products.filter(function (product) {
          return String(product.id) !== id;
        });
        addToRecycleBin({
          id: id,
          product: victim,
          deletedAt: new Date().toISOString(),
          origin: "server-sync",
        });
      }
      next.removed.push(id);
      applied.push(id);
      dirty = true;
    });
    if (dirty) commit(next);
    return { removed: applied, skipped: skipped };
  };

  var applyRestoreWithLiveVerification = async function (product, snapshot) {
    var clean = sanitize(product);
    if (!clean || !isUsable(clean)) {
      throw new Error("Backup snapshot product is invalid or incomplete.");
    }
    var key = String(clean.id);
    var before = findProductForSync(key);
    var backup = recordLocalBackupSnapshot(before || clean, "restore", {
      restoredFrom: snapshot && snapshot.snapshotId ? snapshot.snapshotId : "",
    });
    var restored = storeLocalRestoredProduct(clean, { snapshotId: snapshot ? snapshot.snapshotId : "" });
    queuePendingSync(key, "restore", backup.snapshotId, {
      productTitle: restored.title || "",
      source: "storage-vault",
    });
    schedulePendingSync();
    return {
      ok: true,
      synced: false,
      pending: readSyncQueue().length,
      product: restored,
      snapshotId: backup.snapshotId,
      queued: true,
    };
  };

  var snapshotProductHasVisual = function (product) {
    if (!product || typeof product !== "object") return false;
    if (typeof product.image === "string" && product.image.trim()) return true;
    return Array.isArray(product.images) && product.images.some(function (item) {
      return typeof item === "string" && item.trim();
    });
  };

  var restoreFromBackup = async function (snapshotId) {
    var key = String(snapshotId === null || snapshotId === undefined ? "" : snapshotId).trim();
    if (!key) throw new Error("Restore needs a snapshot id.");
    var snapshot = findBackupSnapshot(key);
    var localProduct =
      snapshot && snapshot.product && typeof snapshot.product === "object" && !Array.isArray(snapshot.product)
        ? snapshot.product
        : null;
    /* Only trust the local copy when it is the complete snapshot; slim/meta
       copies (imagesOmitted/metadataOnly or missing photo) must come from the
       authoritative server Product Backups row instead of restoring a
       photo-less ghost product. */
    if (
      localProduct &&
      !snapshot.metadataOnly &&
      !snapshot.imagesOmitted &&
      snapshotProductHasVisual(localProduct)
    ) {
      return await applyRestoreWithLiveVerification(localProduct, snapshot);
    }
    /* Prefer the server backup vault and pull the verified product back into
       the local catalogue. If the server copy is unavailable but we still hold
       a usable local product, fall back to restoring that copy locally. */
    var backend = requireLiveBackend();
    if (typeof backend.restoreProductBackup !== "function") {
      if (localProduct) return await applyRestoreWithLiveVerification(localProduct, snapshot);
      throw new Error("Backup snapshot not found: " + key);
    }
    var response = null;
    try {
      response = await backend.restoreProductBackup(key);
    } catch (serverError) {
      if (localProduct) {
        try {
          return await applyRestoreWithLiveVerification(localProduct, snapshot);
        } catch (localError) {
          throw serverError;
        }
      }
      throw serverError;
    }
    var restoredProduct =
      response && response.restored && response.restored.product
        ? response.restored.product
        : response && response.product
          ? response.product
          : null;
    if (!restoredProduct) {
      if (localProduct) return await applyRestoreWithLiveVerification(localProduct, snapshot);
      throw new Error("Live server restore returned no product for snapshot " + key + ".");
    }
    var before = findProductForSync(restoredProduct.id);
    recordLocalBackupSnapshot(before || restoredProduct, "restore", { restoredFrom: key });
    var localRestored = storeLocalRestoredProduct(restoredProduct, { snapshotId: key });
    var queue = readSyncQueue().filter(function (entry) {
      return String(entry.productId) !== String(localRestored.id);
    });
    writeSyncQueue(queue);
    writeSyncStatus("synced", "Restored snapshot " + key + " and verified it on the live server.", {
      pending: 0,
      lastError: "",
      failedProductId: "",
    });
    return {
      ok: true,
      synced: true,
      pending: readSyncQueue().length,
      product: localRestored,
      snapshotId: key,
      serverRestored: true,
    };
  };

  /* Removes every local trace of a permanently deleted product: matching
     backup-vault snapshots (and in-memory copies), active store row, recycle
     bin entry, verified-vault safety copy and stale queued mutations. The
     caller queues one background `purge` entry so the server wipes Product
     Backups, active Products rows and product tombstones in a single call. */
  var purgeLocalProductEverywhere = function (productId, snapshotId, productTitle, source) {
    var key = String(productId === null || productId === undefined ? "" : productId).trim();
    var snapKey = String(snapshotId === null || snapshotId === undefined ? "" : snapshotId).trim();
    var title = String(productTitle || "").trim();
    if (!key && !snapKey) return { removedSnapshots: 0, removedActive: 0 };

    var vault = readBackupVault();
    var removedSnapshotIds = {};
    var remaining = vault.filter(function (entry) {
      var entrySnap = String((entry && entry.snapshotId) || "").trim();
      var entryProduct = entry && entry.product && typeof entry.product === "object" ? entry.product : {};
      var entryId = String((entry && entry.productId) || entryProduct.id || "").trim();
      var match = (snapKey && entrySnap === snapKey) || (key && entryId === key);
      if (!match) return true;
      if (entrySnap) removedSnapshotIds[entrySnap] = true;
      if (!title) title = String((entry && entry.productTitle) || entryProduct.title || "").trim();
      return false;
    });
    var removedSnapshots = vault.length - remaining.length;
    if (removedSnapshots > 0) {
      try {
        localStorage.setItem(BACKUP_VAULT_STORAGE_KEY, JSON.stringify(remaining));
      } catch (storageError) {}
    }

    var transientKeys = Object.keys(transientBackupSnapshots);
    transientKeys.forEach(function (id) {
      var snap = transientBackupSnapshots[id];
      var snapProd = snap && snap.product && typeof snap.product === "object" ? snap.product : {};
      var snapProductId = String((snap && snap.productId) || snapProd.id || "").trim();
      if (
        removedSnapshotIds[id] ||
        (snapKey && String(id) === snapKey) ||
        (key && snapProductId === key)
      ) {
        delete transientBackupSnapshots[id];
      }
    });
    transientBackupOrder = transientBackupOrder.filter(function (id) {
      return Object.prototype.hasOwnProperty.call(transientBackupSnapshots, id);
    });

    var removedActive = 0;
    if (key) {
      var next = readStore();
      next.products = next.products.filter(function (product) {
        if (String(product.id) === key) {
          removedActive++;
          return false;
        }
        return true;
      });
      if (next.removed.indexOf(key) === -1) next.removed.push(key);
      commit(next);
      removeFromRecycleBin([key]);
      purgeVerifiedRows_([key], title ? [title] : []);
      addToPurgeRegistry([
        {
          id: key,
          title: title,
          reason: "permanent-delete",
          source: String(source || "storage-vault"),
        },
      ]);
    }

    var queue = readSyncQueue().filter(function (entry) {
      var entryId = String((entry && entry.productId) || "").trim();
      var entrySnap = String((entry && entry.snapshotId) || "").trim();
      if (key && entryId === key) return false;
      if (snapKey && entrySnap === snapKey) return false;
      return true;
    });
    writeSyncQueue(queue);

    return {
      removedSnapshots: removedSnapshots,
      removedActive: removedActive,
      productId: key,
      productTitle: title,
    };
  };

  /* Explicit admin-only Permanent Delete from the Storage Vault. Applies
     immediately to the local store/vault/recycle bin, then queues a background
     server purge that removes Product Backups rows, active Products rows and
     product tombstones so no ghost copy can survive anywhere. */
  var deleteBackupSnapshot = async function (snapshotId, snapshotMeta) {
    var key = String(snapshotId === null || snapshotId === undefined ? "" : snapshotId).trim();
    if (!key) throw new Error("Permanent delete needs a snapshot id.");
    var compactMeta = snapshotMeta && typeof snapshotMeta === "object" && !Array.isArray(snapshotMeta)
      ? snapshotMeta
      : {};
    var metaProduct =
      compactMeta.product && typeof compactMeta.product === "object" && !Array.isArray(compactMeta.product)
        ? compactMeta.product
        : null;
    var snapshot = findBackupSnapshot(key);
    var product = snapshot && snapshot.product ? snapshot.product : metaProduct;
    var productId = String(
      (snapshot && snapshot.productId) ||
        compactMeta.productId ||
        (metaProduct && metaProduct.id) ||
        (product && product.id) ||
        ""
    ).trim();
    var productTitle = String(
      (snapshot && snapshot.productTitle) ||
        compactMeta.productTitle ||
        (metaProduct && metaProduct.title) ||
        (product && product.title) ||
        ""
    ).trim();
    var purge = purgeLocalProductEverywhere(productId, key, productTitle, "storage-vault");
    productId = purge.productId || productId;
    productTitle = purge.productTitle || productTitle;
    queuePendingSync(productId, "purge", key, {
      productTitle: productTitle,
      source: "storage-vault",
    });
    schedulePendingSync();
    return {
      ok: true,
      synced: false,
      pending: readSyncQueue().length,
      snapshotId: key,
      productId: productId,
      deleted: true,
      removedLocal: !!(snapshot || purge.removedSnapshots || purge.removedActive),
      removedSnapshots: purge.removedSnapshots,
      removedActive: purge.removedActive,
      alreadyGone: !snapshot,
      queued: true,
    };
  };

  /* ------------------------------------------------------------------ *
   * Store API
   * ------------------------------------------------------------------ */
  var store = {
    storageKey: MASTER_STORAGE_KEY,
    categories: CATEGORIES,
    priceBucketFor: priceBucketFor,
    resolve: resolve,
    setDefaults: function (list) {
      defaults = Array.isArray(list) ? list : [];
      repairStoredImages();
      notify();
      return true;
    },
    read: function () {
      return resolve(defaults);
    },
    subscribe: function (fn) {
      if (typeof fn !== "function") return function () {};
      subscribers.push(fn);
      return function () {
        subscribers = subscribers.filter(function (entry) {
          return entry !== fn;
        });
      };
    },
    raw: readStore,

    /* The pieces the admin published, as opposed to edits to pieces that
       already shipped. The storefront's New In rail needs exactly this list:
       the catalogue itself holds every built-in product, and appending all of
       those to a curated arrivals row would bury the six pieces it is meant
       to showcase. Deleted pieces are filtered out because resolve() already
       drops them by tombstone. */
    created: function () {
      var base = new Set(
        (Array.isArray(defaults) ? defaults : []).map(function (product) {
          return String(product.id);
        })
      );

      /* Chronological += newest first: each admin publish carries its exact
         dateAdded stamp, so the arrivals rail reads like the boutique's own
         timeline — and pieces published without a stamp (legacy) fall to
         the end instead of jumping ahead. */
      return resolve(defaults)
        .filter(function (product) {
          return !base.has(String(product.id));
        })
        .sort(function (a, b) {
          var at = normalizeDateAdded(a.dateAdded);
          var bt = normalizeDateAdded(b.dateAdded);
          var an = at ? Date.parse(at) : 0;
          var bn = bt ? Date.parse(bt) : 0;
          return bn - an;
        });
    },

    add: function (input) {
      var current = resolve(defaults);
      var id = nextId();
      var source = isPlainProduct(input) ? input : {};
      var product = sanitize({
        id: id,
        title: source.title,
        price: source.price,
        category: source.category,
        type: source.type,
        image: source.image,
        images: source.images,
        description: source.description,
        badge: source.badge,
        stock: source.stock,
        outOfStock: source.outOfStock === true,
        /* Exact creation timestamp of this admin publish. Every later save
           preserves it verbatim (see sanitize()), so the "when was this
           stored?" answer is permanent evidence, not a moving target. */
        dateAdded: new Date().toISOString(),
      });

      if (!product) {
        throw new Error(
          "A product needs a name, type, valid price and stock before it can be published."
        );
      }
      if (!isUsable(product)) {
        throw new Error("A product needs a name and a price above 0 AED.");
      }
      var blockedReason = dummyReasonFor(product);
      if (blockedReason) {
        throw new Error("That product cannot be published (" + blockedReason + ").");
      }

      if (current.some(function (p) {
        return String(p.title).toLowerCase() === product.title.toLowerCase();
      })) {
        throw new Error('"' + product.title + '" is already in the catalogue.');
      }

      /* Backup-first: the new record is captured in the immutable vault
         BEFORE it is committed to the active catalogue, then queued for
         verified live sync. A sync failure never loses the local piece. */
      var snapshot = recordLocalBackupSnapshot(product, "add", { source: "editor" });

      var next = readStore();
      next.removed = next.removed.filter(function (key) {
        return key !== String(id);
      });
      next.products.push(product);
      commit(next);
      queuePendingSync(String(product.id), "add", snapshot.snapshotId);
      schedulePendingSync();
      return product;
    },

    update: function (id, patch) {
      var key = String(id === null || id === undefined ? "" : id).trim();
      var before = findProductForSync(key);
      var result = upsertOverrides(id, patch);
      if (!result.changed) {
        throw new Error("That product is no longer in the catalogue. Refresh the page.");
      }
      var updated = null;
      result.store.products.some(function (item) {
        if (String(item.id) === key) {
          updated = item;
          return true;
        }
        return false;
      });
      var patchObj = isPlainProduct(patch) ? patch : {};
      var patchKeys = Object.keys(patchObj).filter(function (name) {
        return patchObj[name] !== undefined;
      });
      var onlyStock = patchKeys.length > 0 && patchKeys.every(function (name) {
        return name === "stock" || name === "outOfStock";
      });
      var action = "edit";
      if (onlyStock) {
        action = patchKeys.indexOf("stock") !== -1 ? "stock" : "out-of-stock";
      }
      /* Backup-first: snapshot the pre-edit product before committing. */
      var snapshot = recordLocalBackupSnapshot(
        before || updated || patchObj,
        action,
        { source: "editor" }
      );
      commit(result.store);
      queuePendingSync(key, "update", snapshot.snapshotId);
      schedulePendingSync();
      return true;
    },

    setOutOfStock: function (id, outOfStock) {
      return store.update(id, { outOfStock: outOfStock === true });
    },

    /* Writes the count only. The sold-out flag is never inferred from the number —
       a 0 means ample stock, so the flag is owned solely by the admin's
       explicit OUT OF STOCK toggle via setOutOfStock(). Callers that are that
       toggle pass the third argument to land the count and the flag in a single
       write, so a storefront tab can never see a stale count beside a stale
       badge. */
    setStock: function (id, stock, outOfStock) {
      var patch = { stock: stockFor(stock) };
      if (typeof outOfStock === "boolean") patch.outOfStock = outOfStock;
      return store.update(id, patch);
    },

    /* Soft delete via the recycle-bin workflow. The FULL product record —
       every A-to-Z detail, photos, price, stock, badge and its dateAdded
       stamp — is captured into `lurei_recycle_bin` with a `deletedAt`
       timestamp BEFORE anything leaves the active catalogue, so a delete is
       always reversible and the main storage is never broken by it. The
       tombstone still parks the id so defaults and the verified vault
       cannot resurrect the piece behind the owner's back. Permanent
       deletion is a separate, deliberate act: store.purgeFromBin(). */
    remove: function (id) {
      var key = String(id).trim();
      var next = readStore();

      var victim = null;
      next.products.some(function (p) {
        if (String(p.id) === key) {
          victim = p;
          return true;
        }
        return false;
      });
      if (!victim) victim = findProductForSync(key);
      if (!victim) {
        throw new Error("That product is no longer in the catalogue.");
      }
      /* Backup-first: full snapshot recorded before the piece can leave the
         active catalogue; then it lands in the recycle bin as before. */
      var snapshot = recordLocalBackupSnapshot(victim, "remove", {
        source: "storefront-editor",
      });

      next.products = next.products.filter(function (p) {
        return String(p.id) !== key;
      });

      addToRecycleBin({
        id: key,
        product: victim,
        deletedAt: new Date().toISOString(),
        origin: "storefront-editor",
      });

      if (next.removed.indexOf(key) === -1) next.removed.push(key);
      commit(next);
      queuePendingSync(key, "remove", snapshot.snapshotId);
      schedulePendingSync();
      return true;
    },

    /* Reverse of remove(): clears the tombstone and — when the record no
       longer lives in the active store — puts the binned copy straight
       back, byte-for-byte, original dateAdded intact. */
    restore: function (id) {
      var key = String(id).trim();
      var next = readStore();
      next.removed = next.removed.filter(function (entry) {
        return entry !== key;
      });

      var present = next.products.some(function (p) {
        return String(p.id) === key;
      });
      var seed = null;
      if (present) {
        seed = next.products.filter(function (p) {
          return String(p.id) === key;
        })[0];
      }
      if (!seed) {
        readRecycleBin().some(function (entry) {
          if (String(entry.id) === key) {
            seed = entry.product;
            return true;
          }
          return false;
        });
      }
      if (!seed) seed = findProductForSync(key);
      if (!seed) {
        throw new Error("That product is no longer available to restore.");
      }
      /* Backup-first snapshot before restoring, then clear any purge/tombstone
         state so the piece can re-enter the catalogue deterministically. */
      var snapshot = recordLocalBackupSnapshot(seed, "restore", { source: "recycle-bin" });
      clearPurgeRegistryForRestore(seed);
      if (!present) {
        var revived = sanitize(seed);
        if (!revived || !isUsable(revived)) {
          throw new Error("That binned product record is invalid or incomplete.");
        }
        next.products.push(revived);
      }

      removeFromRecycleBin([key]);
      commit(next);
      queuePendingSync(key, "restore", snapshot.snapshotId);
      schedulePendingSync();
      return true;
    },

    /* ---------------- Recycle bin workflow ---------------- */

    /* Everything currently resting in `lurei_recycle_bin`, newest deletion
       first, each with its full product record and deletedAt stamp. */
    bin: function () {
      return readRecycleBin();
    },

    /* Restore a binned product into the live catalogue immediately and let the
       background queue push it to the live server without blocking the UI. */
    restoreFromBin: async function (id) {
      var key = String(id === null || id === undefined ? "" : id).trim();
      store.restore(key);
      var product = findProductForSync(key);
      return { ok: true, synced: false, pending: readSyncQueue().length, product: product, restoredId: key, queued: true };
    },

    /* PERMANENT delete — the only destructive step in the workflow, and the
       ONLY action that erases a product everywhere at once:
         1. `lurei_recycle_bin`   — the binned full record is erased.
         2. `lurei_verified_products` — the vault's safety copy AND its frozen
            member-list entry are removed (deliberate exception to the
            merge-only vault rule; the tombstone stays as the resurrection
            guard so defaults / vault seeding can never re-attach the piece).
         3. `lurei_new_admin_products` — the registry re-derives on the commit
            below and drops the row automatically.
         4. IndexedDB — commit() rewrites the durable mirror with a fresh
            timestamp, so no older snapshot can resurrect the record.
         5. Google Sheets "Products" tab — a best-effort deleteProduct request
            removes the row from the cloud copy (local already wiped either
            way; a Sheets failure is logged, never surfaced as an error). */
    purgeFromBin: async function (id) {
      var key = String(id === null || id === undefined ? "" : id).trim();

      /* Capture the binned record BEFORE erasing it, so the purged vault,
         verified-vault wipe and live purge know exactly which id + title to
         target. */
      var binned = null;
      readRecycleBin().some(function (entry) {
        if (String(entry.id) === key) {
          binned = entry;
          return true;
        }
        return false;
      });
      if (!binned) {
        throw new Error("That item is no longer in the Recycle Bin.");
      }
      var snapshotTarget = binned.product || findProductForSync(key);
      if (!snapshotTarget) {
        throw new Error("That binned item has no product record to back up.");
      }

      /* Full local wipe first (synchronous, instant UI). Queued mutations for
         this product are dropped by the helper, then one background purge
         entry removes it from server Product Backups, active Products rows
         and tombstones with zero leftover ghosts. */
      var purge = purgeLocalProductEverywhere(
        key,
        "",
        snapshotTarget.title || (binned.product && binned.product.title) || "",
        "recycle-bin"
      );

      /* Commit durability: flush the tombstoned state to IndexedDB right
         away, then scrub every local and mirror layer so the purged piece
         cannot come back after an idle period or reload. */
      try {
        var flushed = flushIndexedDbWrite();
        try {
          runCatalogPurityGuard({ force: true });
        } catch (guardError) {}
        var scrubMirrors = function () {
          try {
            var pendingScrub = scrubIndexedDbPurity();
            if (pendingScrub && typeof pendingScrub.catch === "function") {
              pendingScrub.catch(function () {});
            }
          } catch (idbScrubError) {}
        };
        if (flushed && typeof flushed.then === "function") {
          flushed.then(scrubMirrors, scrubMirrors);
        } else {
          scrubMirrors();
        }
      } catch (durabilityError) {}

      queuePendingSync(key, "purge", "", {
        productTitle: purge.productTitle || snapshotTarget.title || "",
        source: "recycle-bin",
      });
      schedulePendingSync();
      return {
        ok: true,
        synced: false,
        pending: readSyncQueue().length,
        deletedId: key,
        snapshotId: "",
        product: snapshotTarget,
        removedSnapshots: purge.removedSnapshots,
        queued: true,
      };
    },

    /* Permanently erase every binned record at once — each one goes through
       the exact same full-wipe path as an individual Permanent Delete. */
    emptyBin: async function () {
      var entries = readRecycleBin();
      var results = [];
      for (var i = 0; i < entries.length; i++) {
        try {
          results.push(await store.purgeFromBin(entries[i].id));
        } catch (error) {
          results.push({
            ok: false,
            deletedId: entries[i].id,
            error: String((error && error.message) || error),
          });
        }
      }
      /* purgeFromBin already removed each erased row after its backup
         succeeded; keep any entry that failed before its local wipe so it
         stays visible and can be retried (never drop it silently). */
      var remaining = readRecycleBin();
      writeRecycleBin(remaining);
      var failed = results.filter(function (entry) {
        return entry && entry.ok === false;
      });
      return { ok: failed.length === 0, results: results, failed: failed };
    },

    /* Immutable backup vault + live sync inspection/retry surface. */
    backups: function () {
      return listBackupSnapshots();
    },
    serverBackups: async function () {
      var backend = requireLiveBackend();
      if (typeof backend.listProductBackups !== "function") {
        throw new Error("Live server does not support listProductBackups.");
      }
      var response = await backend.listProductBackups();
      return response && Array.isArray(response.snapshots) ? response.snapshots : [];
    },
    restoreFromBackup: function (snapshotId) {
      return restoreFromBackup(snapshotId);
    },
    deleteBackupSnapshot: function (snapshotId, snapshotMeta) {
      return deleteBackupSnapshot(snapshotId, snapshotMeta);
    },
    syncStatus: function () {
      return readSyncStatus();
    },
    pendingSync: function () {
      return readSyncQueue();
    },
    syncNow: function () {
      return reconcilePendingCatalogue();
    },
    applyServerTombstones: applyServerTombstones,
    adoptServerProduct: adoptVerifiedServerProduct,
    reconcileLiveProducts: reconcileLiveProducts,
    mutationGeneration: function () {
      return catalogueMutationGeneration;
    },
    verifyLiveProduct: async function (id) {
      var backend = requireLiveBackend();
      if (typeof backend.verifyProduct !== "function") {
        throw new Error("Live server does not support verifyProduct.");
      }
      var response = await backend.verifyProduct(String(id));
      return response && response.product ? response.product : null;
    },

    /* The dedicated admin-added registry (lurei_new_admin_products): every
       piece published through the Admin Dashboard, with its exact
       dateAdded stamp, newest first. */
    adminNew: function () {
      return readAdminNew().sort(function (a, b) {
        var at = normalizeDateAdded(a.dateAdded);
        var bt = normalizeDateAdded(b.dateAdded);
        var an = at ? Date.parse(at) : 0;
        var bn = bt ? Date.parse(bt) : 0;
        return bn - an;
      });
    },

    /* The permanent verified vault (lurei_verified_products). */
    verified: function () {
      return readVerifiedBase();
    },

    reset: function () {
      /* ONLY the active catalogue layers are cleared here. The permanent
         verified vault (lurei_verified_products), the admin-added registry
         (lurei_new_admin_products) and the recycle bin
         (lurei_recycle_bin) are deliberately NEVER touched — that is what
         makes the verified owner inventory immune to accidental wipes.
         The next recovery sweep re-hydrates the catalogue from the vault
         and the registry automatically. */
      try {
        var keys = [MASTER_STORAGE_KEY, STORE_META_KEY];

        for (var index = 0; index < localStorage.length; index++) {
          var key = localStorage.key(index);
          if (key && key.indexOf(STORE_CHUNK_PREFIX) === 0) keys.push(key);
        }

        keys.forEach(function (key) {
          try {
            localStorage.removeItem(key);
          } catch (removeError) {}
        });
      } catch (error) {
        /* nothing to clear */
      }

      cachedLocalEnvelope = null;
      pendingIndexedDbWrite = null;
      clearTimeout(idbWriteTimer);

      /* Commit an empty generation instead of deleting IndexedDB: the new
         timestamp makes the reset authoritative and removes any race with a
         pending mirror write. */
      writeStore({ products: [], removed: [] });
      notify();
      return true;
    },
  };

  window.LureiCatalogue = {
    storageKey: MASTER_STORAGE_KEY,
    metaStorageKey: STORE_META_KEY,
    chunkKeyPrefix: STORE_CHUNK_PREFIX,
    chunkBytes: STORE_CHUNK_BYTES,
    isMasterStorageKey: isMasterStorageKey,
    editModeKey: EDIT_MODE_STORAGE_KEY,
    editSessionKey: EDIT_SESSION_STORAGE_KEY,
    adminIntentSessionKey: ADMIN_INTENT_SESSION_KEY,
    categories: CATEGORIES,
    defaultVault: DEFAULT_VERIFIED_VAULT,
    sourceManifest: CATALOG_SOURCE_MANIFEST,
    sourceFiles: CATALOG_SOURCE_MANIFEST.map(function (entry) { return entry.file; }),
    resolveCategoryValue: resolveCategoryValue,
    createdCategories: readCreatedCategories,
    categorySuggestionLabels: categorySuggestionLabels,
    maxImageEdge: MAX_IMAGE_EDGE,
    ultraLightImageEdge: ULTRA_LIGHT_IMAGE_EDGE,
    imageQuality: IMAGE_QUALITY,
    imageMinQuality: IMAGE_MIN_QUALITY,
    imageUltraQuality: IMAGE_ULTRA_QUALITY,
    imageTargetMinBytes: IMAGE_TARGET_MIN_BYTES,
    imageTargetMaxBytes: IMAGE_TARGET_MAX_BYTES,
    imageDataUrlSafeChars: IMAGE_DATA_URL_SAFE_CHARS,
    imageDataUrlUploadMaxChars: IMAGE_DATA_URL_UPLOAD_MAX_CHARS,
    maxBytes: MAX_UPLOAD_BYTES,
    priceBucketFor: priceBucketFor,
    resolve: resolve,
    stockFor: stockFor,
    /* Shared image validator: the Sheets re-fetch mapper (normalizeProducts)
       and any other consumer in later scopes must apply the same
       complete-payload rule as sanitizeImage, so truncated Base64 poison
       from the 50k-char cell cap can never enter a render path. */
    isValidImageDataUrl: isValidImageDataUrl,
    sanitizeImage: sanitizeImage,
    sanitizeImages: sanitizeImages,
    sanitizeProduct: sanitize,
    sanitizeShopperItem: sanitizeShopperItem,
    isAllowlistedProductId: isAllowlistedProductId,
    isAdminProductId: isAdminProductId,
    isAddressableProductId: isAddressableProductId,
    resolveProductIdentity: resolveProductIdentity,
    verifiedRowById: verifiedRowById,
    canonicalVerifiedImage: canonicalVerifiedImage,
    maxCataloguePrice: MAX_CATALOGUE_PRICE,
    maxCatalogueStock: MAX_CATALOGUE_STOCK,
    quarantineLogKey: QUARANTINE_LOG_KEY,
    isDummyItem: isDummyItem,
    dummyReasonFor: dummyReasonFor,
    makeBlockState: makeBlockState,
    blockReasonForProduct: blockReasonForProduct,
    created: store.created,
    setDefaults: store.setDefaults,
    store: store,
    subscribe: store.subscribe,
    enterEditMode: enterEditMode,
    exitEditMode: exitEditMode,
    canEdit: mayEdit,
    isEditModeRequested: isEditModeRequested,
    isEditSessionActive: isEditSessionActive,
    isEditIntentActive: isEditIntentActive,
    shouldEdit: shouldEdit,
    hydrateFromIndexedDb: hydrateFromIndexedDb,
    recoverFromAllStorage: recoverFromAllStorage,
    /* Last sweep result: { recoveredCount, changed, purgedCount, purged,
       layers }. The storefront boot and collections.html both surface it
       in the console for auditing. */
    recoveryReport: function () { return lastRecoveryReport; },
    /* Titles permanently blocked as dummy/test seed rows. */
    purgedItems: readPurgeRegistry,
    /* Dual-storage lifecycle surface:
       verifiedBase()  — the permanent lock on lurei_verified_products.
       adminNewProducts() — every Admin Dashboard publish from
                            lurei_new_admin_products, dateAdded newest first.
       recycleBin() / restoreFromBin(id) / purgeFromBin(id) / emptyBin() —
                            the full permanent-delete workflow. */
    verifiedBaseKey: VERIFIED_STORAGE_KEY,
    adminNewKey: ADMIN_NEW_STORAGE_KEY,
    recycleBinKey: RECYCLE_BIN_STORAGE_KEY,
    backupVaultKey: BACKUP_VAULT_STORAGE_KEY,
    syncQueueKey: SYNC_QUEUE_STORAGE_KEY,
    syncStatusKey: SYNC_STATUS_STORAGE_KEY,
    verifiedBase: readVerifiedBase,
    backupVault: listBackupSnapshots,
    restoreFromBackup: function (snapshotId) { return store.restoreFromBackup(snapshotId); },
    deleteBackupSnapshot: function (snapshotId, snapshotMeta) { return store.deleteBackupSnapshot(snapshotId, snapshotMeta); },
    serverBackups: function () { return store.serverBackups(); },
    syncStatus: function () { return store.syncStatus(); },
    pendingSync: function () { return store.pendingSync(); },
    syncNow: function () { return store.syncNow(); },
    applyServerTombstones: function (meta) { return store.applyServerTombstones(meta); },
    adoptServerProduct: function (product, fallback) { return store.adoptServerProduct(product, fallback); },
    reconcileLiveProducts: function (list) { return store.reconcileLiveProducts(list); },
    mutationGeneration: function () { return store.mutationGeneration(); },
    verifyLiveProduct: function (id) { return store.verifyLiveProduct(id); },
    buildServerProductPayload: buildServerProductPayload,
    adminNewProducts: function () {
      return store.adminNew();
    },
    recycleBin: readRecycleBin,
    restoreFromBin: function (id) { return store.restoreFromBin(id); },
    purgeFromBin: function (id) { return store.purgeFromBin(id); },
    emptyRecycleBin: function () { return store.emptyBin(); },
    /* Disk-level safety net: downloads a single JSON file holding the
       verified vault, the admin-added registry, the recycle bin and the
       live catalogue — a 200% recovery guarantee that survives even a
       full browser wipe, because the file lives outside it. */
    exportCatalogueBackup: function () {
      var snapshot = {
        exportedAt: new Date().toISOString(),
        verified: readVerifiedBase(),
        adminNew: readAdminNew(),
        recycleBin: readRecycleBin(),
        backupVault: readBackupVault(),
        pendingSync: readSyncQueue(),
        syncStatus: readSyncStatus(),
        catalogue: readStore(),
      };
      var blob = new Blob([JSON.stringify(snapshot, null, 2)], {
        type: "application/json",
      });
      var link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "lurei-catalogue-backup-" +
        new Date().toISOString().replace(/[:.]/g, "-") + ".json";
      document.body.appendChild(link);
      link.click();
      setTimeout(function () {
        URL.revokeObjectURL(link.href);
        link.remove();
      }, 500);
      return true;
    },
    /* Re-renders every subscriber from the store — used by the
       collections.html recovery entry point to re-seed the shelf when a
       sweep recovered items the current paint does not show. */
    refreshFromStore: notify,
  };

  /* Compact sync surface for editor/dashboard banners + retry controls. */
  window.LureiSync = {
    status: function () { return readSyncStatus(); },
    pending: function () { return readSyncQueue(); },
    retry: function () { return reconcilePendingCatalogue(); },
    backups: function () { return listBackupSnapshots(); },
    restoreFromBackup: function (snapshotId) { return restoreFromBackup(snapshotId); },
    deleteBackupSnapshot: function (snapshotId, snapshotMeta) { return deleteBackupSnapshot(snapshotId, snapshotMeta); },
    serverBackups: function () {
      return store.serverBackups();
    },
    verifyProduct: function (id) {
      return store.verifyLiveProduct(id);
    },
  };

  /* Any other tab on the site re-renders the moment the catalogue moves,
     and every catalogue move from another tab also triggers a fresh
     storage sweep, so owner products added in the dashboard (or recovered
     there) can never be missed by a tab that was already open. */
  window.addEventListener("storage", function (event) {
    if (!isMasterStorageKey(event.key)) return;
    notify();
    scheduleSecondarySweep();
  });

  /* Keep the durable mirror in step with the newest local state on every
     load: if a commit only reached the chunked keys (mirror write lost or
     deferred), the local envelope is pushed to IndexedDB, so a later
     quota wipe or browser data purge can always be fully reversed by
     hydrateFromIndexedDb(). */
  var syncMirrorFreshness = function () {
    readCatalogueDb()
      .then(function (record) {
        var envelope = readEnvelope();
        if (!envelope || !envelope.payload) return;
        var localStamp = Number(envelope.updatedAt) || 0;
        var mirrorStamp = record && Number(record.updatedAt) || 0;
        if (localStamp > mirrorStamp) {
          writeCatalogueDb(envelope.payload, localStamp);
        }
      })
      .catch(function () {});
  };

  /* IMMEDIATE-ON-LOAD CONSOLIDATION. An async function executes
     synchronously up to its first await, so this call merges every
     fragmented chunk key, the legacy master key, sessionStorage, and any
     unknown cache into the master inventory — and writes the merged
     result back to the primary localStorage keys and the IndexedDB
     mirror — before the storefront boot below renders its grid. The boot
     awaits this same run via the shared memo before paint. */

  /* ------------------------------------------------------------------ *
   * One-time catalogue purity guard (boot / cache-load)
   * ------------------------------------------------------------------ *
   * Stale localStorage / sessionStorage / IndexedDB snapshots and
   * mismatched Google Sheets rows from older builds can carry apparel
   * (Prayer Dress, Kaftan, Kids Frock, MOJA Cap, co-ords, maxi dresses),
   * dummy seeds ("iiehiia", "ring") or initials rows (GL/CS/TL/EI/WL).
   * Every read path blocks them, and this versioned boot guard also
   * scrubs them out of the persisted layers once so they cannot keep
   * resurfacing or paint a monogram over a valid assets/products file.
   * ------------------------------------------------------------------ */
  var PURITY_GUARD_KEY = "lurei_catalog_purity_guard";
  var PURITY_GUARD_VERSION = 3;
  var lastPurityReport = null;

  var isPurityScannableKey = function (key) {
    if (!key) return false;
    if (isCatalogueStorageKey(key)) return true;
    if (NON_CATALOGUE_STORAGE_KEYS.indexOf(key) !== -1) return false;
    if (NON_CATALOGUE_KEY_PATTERN.test(key)) return false;
    return key.indexOf("lurei_") === 0;
  };

  var scrubLocalCatalogueStorage = function () {
    var purged = [];
    var purgeEntries = [];
    var changedKeys = [];
    var sessionChangedKeys = [];
    if (typeof localStorage === "undefined" || !localStorage) {
      return { purged: purged, changedKeys: changedKeys, sessionChangedKeys: sessionChangedKeys };
    }

    var blockState = null;
    var binCheckState = null;
    try {
      blockState = makeBlockState(readStore().removed);
    } catch (error) {
      blockState = makeBlockState([]);
    }
    try {
      binCheckState = makePurgeState();
    } catch (error) {
      binCheckState = makeBlockState([]);
    }

    var rowIdOf = function (row) {
      if (!isPlainProduct(row)) return "";
      return row.id === null || row.id === undefined ? "" : String(row.id);
    };
    var rowTitleOf = function (row) {
      if (!isPlainProduct(row)) return "";
      return String(row.title || row.name || "").trim();
    };

    /* Returns a non-empty reason when the row must be quarantined. */
    var badRowReason = function (row, source, checkState) {
      var id = rowIdOf(row);
      var title = rowTitleOf(row);
      var reason = "";
      if (!isPlainProduct(row)) {
        reason = "malformed product record";
      } else {
        var dummy = dummyReasonFor(row);
        if (dummy) {
          reason = dummy;
        } else {
          var clean = sanitize(row);
          if (!clean) {
            reason = "unverified/non-allowlisted product";
          } else if (!isUsable(clean)) {
            reason = "invalid product metadata";
          } else {
            var blocked = blockReasonForProduct(clean, checkState || blockState, {
              matchPurgeTitle: true,
              matchBinTitle: true,
            });
            if (blocked) reason = blocked;
          }
        }
      }
      if (!reason) return "";
      purged.push({ id: id, title: title, source: source, reason: reason });
      if (isPlainProduct(row) && dummyReasonFor(row)) {
        purgeEntries.push({
          id: id || undefined,
          title: title,
          reason: reason,
          source: source,
        });
      }
      return reason;
    };

    var scrubRows = function (rows, source) {
      var kept = [];
      var dirty = false;
      (Array.isArray(rows) ? rows : []).forEach(function (row) {
        if (badRowReason(row, source, blockState)) {
          dirty = true;
          return;
        }
        var clean = sanitize(row);
        if (!clean) {
          dirty = true;
          return;
        }
        if (JSON.stringify(clean) !== JSON.stringify(row)) dirty = true;
        kept.push(clean);
      });
      return { rows: kept, dirty: dirty };
    };

    var removeAreaKey = function (area, key, isLocal, reason) {
      try {
        area.removeItem(key);
      } catch (removeError) {}
      if (isLocal) quarantineStoredKey(key, reason);
      else recordQuarantine("session:" + key, reason);
    };

    var readAreaValue = function (area, key, isLocal) {
      var raw = null;
      try {
        raw = area.getItem(key);
      } catch (error) {
        raw = null;
      }
      if (raw === null || raw === undefined || raw === "") {
        return { hadValue: false, value: null };
      }
      if (isLocal) {
        return { hadValue: true, value: parseStoredJSON(raw, null, key) };
      }
      try {
        return { hadValue: true, value: JSON.parse(raw) };
      } catch (error) {
        recordQuarantine("session:" + key, "malformed JSON", error && error.message);
        try {
          area.removeItem(key);
        } catch (removeError) {}
        sessionChangedKeys.push(key);
        return { hadValue: false, value: null };
      }
    };

    var noteParseCorruption = function (key, isLocal) {
      if (isLocal) {
        changedKeys.push(key);
        if (key.indexOf(STORE_CHUNK_PREFIX) === 0) {
          quarantineStoredKey(STORE_META_KEY, "corrupt catalogue chunk");
          changedKeys.push(STORE_META_KEY);
        }
      } else {
        sessionChangedKeys.push(key);
      }
    };

    var scrubShopperList = function (area, key, isLocal, targetList) {
      var read = readAreaValue(area, key, isLocal);
      if (!read.hadValue) return;
      if (read.value === null) {
        noteParseCorruption(key, isLocal);
        return;
      }
      if (!Array.isArray(read.value)) {
        removeAreaKey(area, key, isLocal, "invalid shopper list");
        targetList.push(key);
        return;
      }
      var kept = [];
      var dirty = false;
      read.value.forEach(function (item) {
        var clean = sanitizeShopperItem(item, blockState);
        if (!clean) {
          dirty = true;
          purged.push({
            id: rowIdOf(item),
            title: rowTitleOf(item),
            source: key,
            reason: "removed/unverified cart or wishlist item",
          });
          return;
        }
        if (JSON.stringify(clean) !== JSON.stringify(item)) dirty = true;
        kept.push(clean);
      });
      if (dirty) {
        try {
          area.setItem(key, JSON.stringify(kept));
        } catch (error) {}
        targetList.push(key);
      }
    };

    var scrubRecycleBinKey = function (area, key, isLocal, targetList) {
      var read = readAreaValue(area, key, isLocal);
      if (!read.hadValue) return;
      if (read.value === null) {
        noteParseCorruption(key, isLocal);
        return;
      }
      if (!Array.isArray(read.value)) {
        removeAreaKey(area, key, isLocal, "invalid recycle bin");
        targetList.push(key);
        return;
      }
      var kept = [];
      var dirty = false;
      read.value.forEach(function (entry) {
        if (!isPlainProduct(entry) || !isPlainProduct(entry.product)) {
          dirty = true;
          purged.push({
            id: rowIdOf(entry),
            title: rowTitleOf(entry),
            source: key,
            reason: "malformed recycle-bin entry",
          });
          return;
        }
        /* Binned rows are checked against permanent-purge + dummy registries
           only (their own bin id must not reject the valid stored copy). */
        if (badRowReason(entry.product, key, binCheckState)) {
          dirty = true;
          return;
        }
        var clean = sanitize(entry.product);
        if (!clean) {
          dirty = true;
          return;
        }
        var next = Object.assign({}, entry, {
          id: String(clean.id),
          product: clean,
        });
        if (JSON.stringify(next) !== JSON.stringify(entry)) dirty = true;
        kept.push(next);
      });
      if (dirty) {
        try {
          area.setItem(key, JSON.stringify(kept));
        } catch (error) {}
        targetList.push(key);
      }
    };

    var scrubCatalogueKey = function (area, key, isLocal, targetList) {
      var read = readAreaValue(area, key, isLocal);
      if (!read.hadValue) return;
      if (read.value === null) {
        noteParseCorruption(key, isLocal);
        return;
      }
      var parsed = read.value;
      var source = key;

      if (key === STORE_META_KEY) {
        if (
          !isPlainProduct(parsed) ||
          parsed.chunked !== true ||
          !parsed.generation ||
          !isFinite(Number(parsed.chunkCount)) ||
          Number(parsed.chunkCount) < 0
        ) {
          removeAreaKey(area, key, isLocal, "invalid store metadata");
          targetList.push(key);
        }
        return;
      }

      var rows = unwrapProductRows(parsed);
      if (rows) {
        var result = scrubRows(rows, source);
        var dirty = result.dirty || !Array.isArray(parsed);
        var next = parsed;
        if (Array.isArray(parsed)) {
          next = result.rows;
        } else if (dirty) {
          next = Object.assign({}, parsed, { products: result.rows });
        }
        if (
          isPlainProduct(next) &&
          Array.isArray(next.members)
        ) {
          var presentTitles = {};
          result.rows.forEach(function (row) {
            var titleKey = normalizeTitle(row.title);
            if (titleKey) presentTitles[titleKey] = true;
          });
          var keptMembers = next.members.filter(function (title) {
            return !!presentTitles[normalizeTitle(title)];
          });
          if (keptMembers.length !== next.members.length) {
            next = Object.assign({}, next, { members: keptMembers });
            dirty = true;
          }
        }
        if (dirty) {
          try {
            if (key.indexOf(STORE_CHUNK_PREFIX) === 0 && result.rows.length === 0) {
              area.removeItem(key);
            } else {
              area.setItem(key, JSON.stringify(next));
            }
          } catch (writeError) {}
          targetList.push(key);
        }
        return;
      }

      /* A single product-shaped cache record under a legacy key. */
      if (
        isPlainProduct(parsed) &&
        (parsed.id !== undefined ||
          parsed.title !== undefined ||
          parsed.name !== undefined ||
          parsed.image !== undefined)
      ) {
        if (badRowReason(parsed, source, blockState)) {
          removeAreaKey(area, key, isLocal, "unverified product cache record");
          targetList.push(key);
          return;
        }
        var clean = sanitize(parsed);
        if (!clean) {
          removeAreaKey(area, key, isLocal, "unverified product cache record");
          targetList.push(key);
          return;
        }
        if (JSON.stringify(clean) !== JSON.stringify(parsed)) {
          try {
            area.setItem(key, JSON.stringify(clean));
          } catch (error) {}
          targetList.push(key);
        }
        return;
      }

      /* Valid JSON with an unrecognisable catalogue shape: quarantine it. */
      removeAreaKey(area, key, isLocal, "invalid catalogue wrapper");
      targetList.push(key);
    };

    var localKeys = [];
    try {
      for (var k = 0; k < localStorage.length; k++) {
        var keyName = localStorage.key(k);
        if (
          keyName &&
          keyName !== PURITY_GUARD_KEY &&
          keyName !== QUARANTINE_LOG_KEY
        ) {
          localKeys.push(keyName);
        }
      }
    } catch (error) {
      return { purged: purged, changedKeys: changedKeys, sessionChangedKeys: sessionChangedKeys };
    }

    localKeys.forEach(function (key) {
      if (key === RECYCLE_BIN_STORAGE_KEY) {
        scrubRecycleBinKey(localStorage, key, true, changedKeys);
        return;
      }
      if (key === "lurei_cart" || key === "lurei_wishlist") {
        scrubShopperList(localStorage, key, true, changedKeys);
        return;
      }
      if (!isPurityScannableKey(key)) return;
      scrubCatalogueKey(localStorage, key, true, changedKeys);
    });

    /* Tab-scoped catalogue snapshots (sessionStorage) are scrubbed with the
       same rules; non-catalogue session flags/tokens are never touched. */
    try {
      if (typeof sessionStorage !== "undefined" && sessionStorage) {
        var sessionKeys = [];
        for (var s = 0; s < sessionStorage.length; s++) {
          var sessionKey = sessionStorage.key(s);
          if (sessionKey && isCatalogueStorageKey(sessionKey)) {
            sessionKeys.push(sessionKey);
          }
        }
        sessionKeys.forEach(function (key) {
          scrubCatalogueKey(sessionStorage, key, false, sessionChangedKeys);
        });
      }
    } catch (error) {}

    /* Chunked store: keep the meta productCount in sync after scrubbing. */
    var touchedChunks = changedKeys.some(function (key) {
      return key.indexOf(STORE_CHUNK_PREFIX) === 0;
    });
    var metaStillPresent = readFlag(STORE_META_KEY) !== null;
    if (touchedChunks && metaStillPresent) {
      var meta = readStoreMeta();
      if (meta) {
        var total = 0;
        var count = Math.floor(Number(meta.chunkCount) || 0);
        for (var c = 0; c < count; c++) {
          var chunk = parseStoredJSON(readFlag(chunkKeyFor(meta.generation, c)), null);
          var chunkRows = unwrapProductRows(chunk);
          if (chunkRows) total += chunkRows.length;
        }
        meta.productCount = total;
        writeFlag(STORE_META_KEY, JSON.stringify(meta));
        changedKeys.push(STORE_META_KEY);
      }
    }

    if (purgeEntries.length) addToPurgeRegistry(purgeEntries);
    return {
      purged: purged,
      changedKeys: changedKeys,
      sessionChangedKeys: sessionChangedKeys,
    };
  };

  var scrubIndexedDbPurity = function () {
    var purgeState = null;
    try {
      purgeState = makePurgeState();
    } catch (error) {
      purgeState = { ids: {}, titles: {}, dummyTitles: {} };
    }
    return readCatalogueDb()
      .then(function (record) {
        if (!record || typeof record !== "object" || !record.payload) return false;
        var rawRows = unwrapProductRows(record.payload);
        var clean = sanitizeMirrorPayload(record.payload);
        var dirty = !clean || !rawRows;
        if (!dirty) {
          var rawRemoved = isPlainProduct(record.payload)
            ? normalizeRemovedList(record.payload.removed)
            : [];
          if (
            JSON.stringify(clean.products) !== JSON.stringify(rawRows) ||
            JSON.stringify(clean.removed) !== JSON.stringify(rawRemoved)
          ) {
            dirty = true;
          }
        }
        if (!dirty) return false;
        if (!clean) clean = { version: STORE_VERSION, products: [], removed: [] };
        return writeCatalogueDb(clean, Number(record.updatedAt) || Date.now())
          .then(function () { return true; });
      })
      .then(function (masterScrubbed) {
        return readBinMirrorDb().then(function (entries) {
          if (!Array.isArray(entries) || !entries.length) return masterScrubbed;
          var kept = [];
          var binDirty = false;
          entries.forEach(function (entry) {
            if (!isPlainProduct(entry) || !isPlainProduct(entry.product)) {
              binDirty = true;
              return;
            }
            var product = entry.product;
            var idKey = product.id === null || product.id === undefined ? "" : String(product.id);
            var titleKey = normalizeTitle(product.title);
            if (
              isDummyItem(product) ||
              (idKey && purgeState.ids[idKey]) ||
              (titleKey && purgeState.titles[titleKey])
            ) {
              binDirty = true;
              return;
            }
            var cleanProduct = sanitize(product);
            if (!cleanProduct) {
              binDirty = true;
              return;
            }
            var next = Object.assign({}, entry, {
              id: String(cleanProduct.id),
              product: cleanProduct,
            });
            if (JSON.stringify(next) !== JSON.stringify(entry)) binDirty = true;
            kept.push(next);
          });
          if (!binDirty) return masterScrubbed;
          return writeBinMirrorDb(kept).then(function () { return true; });
        });
      })
      .catch(function () {
        return false;
      });
  };

  /* Stale service workers / cache storage from older builds could replay a
     pre-purge catalogue or old image probes. Unregister them on boot. */
  var scrubServiceWorkers = function () {
    var jobs = [];
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.serviceWorker &&
        typeof navigator.serviceWorker.getRegistrations === "function"
      ) {
        jobs.push(
          navigator.serviceWorker
            .getRegistrations()
            .then(function (registrations) {
              return Promise.all(
                (registrations || []).map(function (registration) {
                  try {
                    return registration.unregister();
                  } catch (error) {
                    return Promise.resolve(false);
                  }
                })
              );
            })
            .catch(function () { return false; })
        );
      }
    } catch (error) {}
    try {
      if (typeof caches !== "undefined" && caches && typeof caches.keys === "function") {
        jobs.push(
          caches
            .keys()
            .then(function (keys) {
              return Promise.all(
                (keys || []).map(function (key) {
                  try {
                    return caches.delete(key);
                  } catch (error) {
                    return Promise.resolve(false);
                  }
                })
              );
            })
            .catch(function () { return false; })
        );
      }
    } catch (error) {}
    if (!jobs.length) return Promise.resolve(false);
    return Promise.all(jobs).catch(function () { return false; });
  };

  /* Runs on EVERY boot (not version-gated): the allowlist + purge state is
     applied to localStorage, sessionStorage, the recycle bin, cart/wishlist
     and the IndexedDB mirrors, so nothing purged or unverified survives an
     idle period or reload. */
  var runCatalogPurityGuard = function () {
    var report = {
      ran: false,
      purged: [],
      changedKeys: [],
      sessionChangedKeys: [],
      mirrorScrubbed: false,
      serviceWorkersScrubbed: false,
    };
    var scrub = scrubLocalCatalogueStorage();
    var activeTouched = scrub.changedKeys.some(function (key) {
      return (
        key === MASTER_STORAGE_KEY ||
        key === STORE_META_KEY ||
        key.indexOf(STORE_CHUNK_PREFIX) === 0 ||
        key.indexOf("lurei_products") === 0
      );
    });
    if (activeTouched) {
      try {
        var cleanStore = readStore();
        if (cleanStore.products.length || !cleanStore.removed.length) {
          writeStore(cleanStore);
        }
      } catch (error) {}
    }
    writeFlag(PURITY_GUARD_KEY, String(PURITY_GUARD_VERSION));
    report.ran = true;
    report.purged = scrub.purged;
    report.changedKeys = scrub.changedKeys;
    report.sessionChangedKeys = scrub.sessionChangedKeys || [];
    lastPurityReport = report;

    try {
      var idbJob = scrubIndexedDbPurity();
      if (idbJob && typeof idbJob.then === "function") {
        idbJob.then(function (scrubbed) {
          report.mirrorScrubbed = !!scrubbed;
        }).catch(function () {});
      }
      var swJob = scrubServiceWorkers();
      if (swJob && typeof swJob.then === "function") {
        swJob.then(function () {
          report.serviceWorkersScrubbed = true;
        }).catch(function () {});
      }
    } catch (error) {}

    if (scrub.purged.length) {
      try {
        console.warn(
          "[Catalogue] purity guard removed " +
            scrub.purged.length +
            " non-allowlisted / purged / dummy row(s):",
          scrub.purged
        );
      } catch (error) {}
    }
    return report;
  };

  /* Expose the guard after its definitions: the window.LureiCatalogue object
     literal above runs before these var assignments, so attaching here keeps
     the public API functional instead of capturing undefined values. */
  if (window.LureiCatalogue) {
    window.LureiCatalogue.runPurityGuard = runCatalogPurityGuard;
    window.LureiCatalogue.purityReport = function () { return lastPurityReport; };
    window.LureiCatalogue.purityGuardKey = PURITY_GUARD_KEY;
    window.LureiCatalogue.purityGuardVersion = PURITY_GUARD_VERSION;
  }

  /* FIRST-PAINT VAULT SEED. On a fresh deployment, a brand-new browser or
     after a full storage reset, the "lurei_verified_products" key does not
     exist yet — which used to leave the storefront and the collections grid
     empty until the owner re-entered every product. This seed closes that
     gap: when (and ONLY when) the vault is empty, the frozen
     DEFAULT_VERIFIED_VAULT is written into it through the regular
     merge-only writer, so the seeding behaves exactly like an admin save —
     complete with the frozen member list, the dateAdded stamps and the
     IndexedDB mirror. Once the vault holds anything at all, this is a
     no-op: live storage, admin edits and the recycle bin stay fully in
     charge, and the default list can never overwrite newer state. */
  var seedDefaultVault = function () {
    var existing = [];
    try {
      existing = readVerifiedBase();
    } catch (error) {
      existing = [];
    }
    if (existing.length) return 0; /* vault already populated — hands off */
    if (!Array.isArray(DEFAULT_VERIFIED_VAULT) || !DEFAULT_VERIFIED_VAULT.length) {
      return 0;
    }
    var seeded = ensureVerifiedVault(DEFAULT_VERIFIED_VAULT, []);
    if (seeded) {
      window.LureiDebug.log(
        "LUREÍ verified vault seeded with " + seeded + " owner products (default vault)."
      );
    }
    return seeded;
  };

  /* Run the versioned purity guard BEFORE seeding/recovery so stale junk
     rows are scrubbed from every persisted catalogue layer on boot. */
  try {
    runCatalogPurityGuard();
  } catch (guardError) {}

  /* Seed the vault before the wipe-guard reads it, so even the very first
     save of this session is protected by the already-locked owner
     inventory. */
  try {
    seedDefaultVault();
  } catch (error) {}

  /* Seed the wipe-guard from the permanent vault the instant the module
     loads, so even the very first save of this session is protected by
     the already-locked owner inventory. */
  try {
    lastVerifiedInventory = readVerifiedBase();
  } catch (error) {}

  try {
    /* Scrub stale IndexedDB master/bin mirrors once per boot alongside the
       localStorage guard; the recovery sweep still filters every row on read. */
    try { scrubIndexedDbPurity(); } catch (idbGuardError) {}
    var earlyRecovery = recoverFromAllStorage();
    Promise.resolve(earlyRecovery).then(function () {
      /* Any pending debounced mirror write is flushed right away so the
         durable layer holds the consolidated inventory immediately. */
      flushIndexedDbWrite();
      syncMirrorFreshness();
    }, function () {
      syncMirrorFreshness();
    });
  } catch (error) {}

  /* Promote a newer IndexedDB payload (e.g. saved after a localStorage quota
     failure) as soon as the database is available. */
  hydrateFromIndexedDb();

  /* Re-materialize any recycle-bin entry the localStorage layer lost to a
     quota failure, from the durable IndexedDB bin mirror. */
  try {
    reconcileRecycleBin().catch(function () {});
  } catch (binReconcileError) {}

  /* Boot reconciliation: drain any queued purge/delete/restore/edit work in
     the background without blocking first paint. Even without an admin token
     the queue is checked so it can be repaired/armed and drained immediately
     after sign-in, focus, reconnect or tab wake. */
  var drainPendingOnWake = function () {
    try {
      if (!readSyncQueue().length) return;
      schedulePendingSync();
    } catch (error) {}
  };
  try {
    if (readSyncQueue().length) {
      schedulePendingSync();
    }
  } catch (syncBootError) {}
  try {
    window.addEventListener("online", drainPendingOnWake);
    window.addEventListener("focus", drainPendingOnWake);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") drainPendingOnWake();
    });
  } catch (listenerError) {}
})();

/* =====================================================================
 * Edit-mode overlay
 *
 * Everything below is created from script, so the catalogue pages keep
 * their existing markup untouched and the overlay simply disappears when
 * edit mode is off.
 * ===================================================================== */

(function () {
  "use strict";

  var catalogue = window.LureiCatalogue;
  if (!catalogue) return;

  var store = catalogue.store;
  var CATEGORIES = catalogue.categories;

  /* Image pipeline defaults local to this scope. The catalogue API exposes
     tuned overrides, but these fallbacks keep progressive canvas compression
     and the Drive/URL upload fallback self-contained so an out-of-scope
     constant can never throw ReferenceError or block publishing. */
  var MAX_IMAGE_EDGE = 1200;
  var ULTRA_LIGHT_IMAGE_EDGE = 640;
  var IMAGE_QUALITY = 0.8;
  var IMAGE_TARGET_MAX_BYTES = 30 * 1024;
  var IMAGE_DATA_URL_SAFE_CHARS = 42100;
  var IMAGE_DATA_URL_UPLOAD_MAX_CHARS = 2000000;
  var IMAGE_MIN_QUALITY = 0.45;
  var IMAGE_ULTRA_QUALITY = 0.35;

  var safeImageDataUrlChars = function () {
    var configured = Number(catalogue.imageDataUrlSafeChars);
    return configured > 0 ? configured : IMAGE_DATA_URL_SAFE_CHARS;
  };

  var maxImageDataUrlChars = function () {
    var configured = Number(catalogue.imageDataUrlUploadMaxChars);
    return configured > 0 ? configured : IMAGE_DATA_URL_UPLOAD_MAX_CHARS;
  };

  var GRID_IDS = ["collections-container", "products-container", "new-in-grid"];

  var grid = null;
  var editingId = null;
  /* Every photo the admin has staged for the product being added. The first
     entry is the card's primary image; the whole list ships as the product's
     gallery. */
  var pendingImages = [];
  /* Which product's "+" angle panel is currently open (edit mode). Kept here
     so decorate() can re-open the panel after a catalogue-wide rebuild. */
  var angleId = null;
  /* When the Edit Photos / Gallery button opens the modal, this holds the
     product being edited; null means the modal is the add-product workflow. */
  var modalTargetId = null;
  var observer = null;
  var unsubscribe = null;
  var mounted = false;
  var barEl = null;
  var fabEl = null;
  var lastFocus = null;
  var REMOTE_SRC = /^(https?:|data:|\/\/)/i;

  /* Validation banners must be fully cleared (not just hidden) between
     attempts so a failed upload can never leave stale error text behind on a
     successful retry or when the modal is reused. */
  var clearErrorBanner = function (host) {
    var target = host && host.getAttribute && host.getAttribute("data-lurei-error") !== null
      ? host
      : host && typeof host.querySelector === "function"
        ? host.querySelector("[data-lurei-error]")
        : null;
    if (!target) return;
    target.textContent = "";
    target.hidden = true;
  };

  var showErrorBanner = function (host, message) {
    var target = host && host.getAttribute && host.getAttribute("data-lurei-error") !== null
      ? host
      : host && typeof host.querySelector === "function"
        ? host.querySelector("[data-lurei-error]")
        : null;
    if (!target) return;
    target.textContent = String(message || "");
    target.hidden = !target.textContent;
  };

  var IMAGE_GLYPH =
    '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" ' +
    'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="4" width="18" height="16" rx="2.5"></rect>' +
    '<circle cx="8.5" cy="9.5" r="1.6"></circle>' +
    '<path d="M21 15.5l-4.5-4.5L7 20.5"></path></svg>';

  var findGrid = function () {
    for (var i = 0; i < GRID_IDS.length; i++) {
      var found = document.getElementById(GRID_IDS[i]);
      if (found) return found;
    }
    return null;
  };

  var escapeHTML = function (value) {
    return String(value === null || value === undefined ? "" : value).replace(
      /[&<>"']/g,
      function (ch) {
        return {
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        }[ch];
      }
    );
  };

  var byId = function (id) {
    return store.read().find(function (product) {
      return String(product.id) === String(id);
    });
  };

  /* Canonical gallery for the editor: stored images first, then the legacy
     single image string, de-duplicated and order-stable. */
  var productGallery = function (product) {
    var out = [];
    var add = function (value) {
      if (typeof value !== "string") return;
      var src = value.trim();
      if (catalogue && typeof catalogue.sanitizeImage === "function") {
        src = catalogue.sanitizeImage(src);
      }
      if (src && out.indexOf(src) === -1) out.push(src);
    };
    if (product) {
      if (Array.isArray(product.images)) product.images.forEach(add);
      add(product.image);
    }
    return out;
  };

  /* ---------------- On-card angle upload panel ---------------- */

  var saveGallery = function (product, gallery, message) {
    var patch = {
      title: product.title,
      price: product.price,
      category: product.category,
      type: product.type,
      description: product.description,
      stock: product.stock,
      outOfStock: product.outOfStock === true,
    };
    if (!(gallery.length && typeof gallery[0] === "string" && gallery[0].trim() !== "")) {
      patch.image = "";
    } else {
      patch.image = gallery[0].trim();
    }
    patch.images = gallery.slice();

    try {
      store.update(product.id, patch);
      if (message) announce(message);
      return true;
    } catch (error) {
      announce(error.message);
      return false;
    }
  };

  var appendGalleryImages = function (product, added) {
    var current = byId(product.id);
    if (!current) {
      announce("That product is no longer in the catalogue.");
      return false;
    }
    var gallery = productGallery(current);
    var appended = 0;
    (added || []).forEach(function (src) {
      if (src && gallery.indexOf(src) === -1) {
        gallery.push(src);
        appended++;
      }
    });
    if (!appended) {
      announce("Those photos have already been uploaded for this catalogue entry.");
      return false;
    }
    return saveGallery(
      current,
      gallery,
      appended + (appended === 1 ? " photo added — HD WebP compressed." : " photos added — HD WebP compressed.")
    );
  };

  var buildAnglePanel = function (product) {
    var wrap = document.createElement("div");
    wrap.className = "lurei-inline lurei-angle";
    wrap.setAttribute("data-lurei-angle", String(product.id));

    wrap.innerHTML =
      '<div class="lurei-inline__head">PHOTOS &amp; ANGLES</div>' +
      '<p class="lurei-modal__error" data-lurei-error hidden></p>' +
      '<div class="lurei-angle__thumbs" data-lurei-angle-thumbs></div>' +
      '<label class="lurei-field">' +
        '<span class="lurei-field__label">Photo URL <span class="lurei-field__optional">optional</span></span>' +
        '<input class="lurei-field__input" type="url" data-lurei-angle-url placeholder="Paste an image URL (https://...)" />' +
      "</label>" +
      '<div class="lurei-inline__actions lurei-angle__actions">' +
        '<button class="lurei-btn lurei-btn--primary" type="button" data-lurei-angle-file>+ ADD ANGLE / EXTRA PHOTO</button>' +
        '<button class="lurei-btn" type="button" data-lurei-angle-urladd>ADD URL</button>' +
        '<button class="lurei-btn" type="button" data-lurei-angle-close>DONE</button>' +
      "</div>" +
      '<input class="lurei-angle__input" type="file" accept="image/*" multiple data-lurei-angle-input hidden />';

    var thumbs = wrap.querySelector("[data-lurei-angle-thumbs]");
    var fileInput = wrap.querySelector("[data-lurei-angle-input]");
    var errorEl = wrap.querySelector("[data-lurei-error]");
    var addFilesButton = wrap.querySelector("[data-lurei-angle-file]");
    var addUrlButton = wrap.querySelector("[data-lurei-angle-urladd]");
    var urlField = wrap.querySelector("[data-lurei-angle-url]");
    var closeButton = wrap.querySelector("[data-lurei-angle-close]");

    var clearErrorMessage = function () {
      if (errorEl) clearErrorBanner(errorEl);
    };

    var showErrorMessage = function (error) {
      var message = (error && error.message) || String(error);
      if (errorEl) showErrorBanner(errorEl, message);
      else announce(message);
    };

    var renderThumbs = function () {
      var current = byId(product.id);
      var gallery = productGallery(current);
      thumbs.replaceChildren();

      gallery.forEach(function (src, index) {
        var cell = document.createElement("div");
        cell.className = "lurei-angle__thumb";

        var img = document.createElement("img");
        img.alt = "";
        img.decoding = "async";
        img.addEventListener(
          "error",
          function () {
            try {
              img.removeAttribute("src");
            } catch (error) {}
            img.hidden = true;
            cell.classList.add("lurei-angle__thumb--missing");
          },
          { once: true }
        );
        img.src = src;
        cell.appendChild(img);

        if (index === 0) {
          var tag = document.createElement("span");
          tag.className = "lurei-angle__main";
          tag.textContent = "Main";
          cell.appendChild(tag);
        }

        var remove = document.createElement("button");
        remove.type = "button";
        remove.className = "lurei-angle__remove";
        remove.setAttribute("data-lurei-angle-remove", String(index));
        remove.setAttribute("aria-label", "Remove photo " + (index + 1));
        remove.innerHTML = "&times;";
        cell.appendChild(remove);

        thumbs.appendChild(cell);
      });

      var emptyNote = document.createElement("p");
      emptyNote.className = "lurei-angle__hint";
      emptyNote.textContent = gallery.length
        ? gallery.length + (gallery.length === 1 ? " photo" : " photos") + " — the first one leads the card"
        : "No photos yet — add the first angle";
      thumbs.appendChild(emptyNote);
    };

    thumbs.addEventListener("click", function (event) {
      var remove = event.target.closest("[data-lurei-angle-remove]");
      if (!remove) return;
      event.preventDefault();
      event.stopPropagation();

      var index = Number(remove.getAttribute("data-lurei-angle-remove"));
      var current = byId(product.id);
      var gallery = productGallery(current);

      if (index < 0 || index >= gallery.length) return;
      gallery.splice(index, 1);
      if (!saveGallery(current, gallery, gallery.length ? gallery.length + " photos saved." : "Photo removed.")) {
        renderThumbs();
      }
    });

    fileInput.addEventListener("change", function () {
      var files = Array.prototype.slice.call(fileInput.files || []).filter(function (file) {
        return file && /^image\//.test(file.type);
      });
      fileInput.value = "";
      if (!files.length) return;

      clearErrorMessage();
      addFilesButton.disabled = true;
      addFilesButton.textContent = "COMPRESSING...";

      readImageBatch(files).then(function (batch) {
        addFilesButton.disabled = false;
        addFilesButton.textContent = "+ ADD ANGLE / EXTRA PHOTO";
        if (batch.values.length) {
          clearErrorMessage();
          appendGalleryImages(product, batch.values);
          return;
        }
        if (batch.error) showErrorMessage(batch.error);
      }).catch(function (error) {
        showErrorMessage(error);
        addFilesButton.disabled = false;
        addFilesButton.textContent = "+ ADD ANGLE / EXTRA PHOTO";
      });
    });

    addFilesButton.addEventListener("click", function () {
      clearErrorMessage();
      fileInput.click();
    });

    addUrlButton.addEventListener("click", function () {
      clearErrorMessage();
      var src = String(urlField.value || "").trim();
      if (!src) {
        showErrorMessage(new Error("Paste a full image URL (https://...) first."));
        urlField.focus();
        return;
      }
      if (!REMOTE_SRC.test(src)) {
        showErrorMessage(new Error("That does not look like an image URL. It should start with https://."));
        urlField.focus();
        return;
      }
      urlField.value = "";
      if (!appendGalleryImages(product, [src])) renderThumbs();
    });

    closeButton.addEventListener("click", function () {
      wrap.remove();
      if (String(angleId) === String(product.id)) angleId = null;
    });

    renderThumbs();
    return wrap;
  };

  var openAnglePanel = function (card, product) {
    if (!card) return;

    Array.prototype.forEach.call(grid.querySelectorAll("[data-lurei-angle]"), function (node) {
      node.remove();
    });

    angleId = product.id;
    var media = card.querySelector(".product-card__media") || card;
    media.appendChild(buildAnglePanel(product));
  };

  var closeAnglePanel = function () {
    if (!grid) return;
    Array.prototype.forEach.call(grid.querySelectorAll("[data-lurei-angle]"), function (node) {
      node.remove();
    });
    angleId = null;
  };

  /* ---------------- Edit-mode session bar ---------------- */

  var leaveEditMode = function () {
    catalogue.exitEditMode();
    var url = new URL(window.location.href);
    url.searchParams.delete("editMode");
    window.history.replaceState({}, "", url.pathname + url.search);
    window.location.reload();
  };

  /* EXIT & SAVE from the dashboard-launched editor: every SAVE already
     persisted to localStorage + backend (store.commit), so exiting only
     clears the edit-session flag and returns the owner straight to the Admin
     Dashboard - never a storefront reload. The admin preview flag is left
     intact so the dashboard guard still admits the navigation, and the target
     carries no editMode parameter so the browser can never restore a cached
     edit view. location.replace() is deliberate: it drops this edit-session
     entry from history, so a later Back gesture can never resurrect the
     editor from bfcache after the flag has been cleared. leaveEditMode above
     stays for the unauthorized-mount path, which must remain here. */
  var editSyncStatusNode = null;
  var editSyncExiting = false;

  var renderEditSyncStatus = function (status) {
    var node = editSyncStatusNode;
    if (!node) return;
    var state = (status && status.state) || "idle";
    var pending = status && status.pending !== undefined ? Number(status.pending) || 0 : 0;
    if (state === "syncing") {
      node.textContent = "SYNCING TO LIVE SERVER...";
      node.dataset.state = "syncing";
    } else if (state === "error") {
      node.textContent =
        "SAVED LOCALLY — SERVER SYNC RETRYING IN BACKGROUND (" + pending + " PENDING)";
      node.dataset.state = "pending";
    } else if (state === "pending" || pending > 0) {
      node.textContent = "SAVED — " + pending + " CHANGE(S) SYNCING IN BACKGROUND";
      node.dataset.state = "pending";
    } else if (state === "synced") {
      node.textContent = "SYNCED ON LIVE SERVER";
      node.dataset.state = "synced";
    } else {
      node.textContent = "";
      node.dataset.state = "idle";
    }
    node.hidden = !node.textContent;
    var retryBtn = document.querySelector("[data-lurei-retry-sync]");
    if (retryBtn) retryBtn.hidden = state !== "error" && pending === 0;
  };

  var exitToDashboard = function () {
    if (editSyncExiting) return;
    editSyncExiting = true;
    var exitBtn = document.querySelector(".lurei-edit-bar__exit");
    if (exitBtn) {
      exitBtn.disabled = true;
      exitBtn.textContent = "EXITING...";
    }
    /* Never block EXIT on a network round-trip: every save/delete already
       committed locally, and the dashboard/boot background queue drains any
       pending live-sync entries automatically. */
    catalogue.exitEditMode();
    try {
      sessionStorage.removeItem("lurei_admin_edit_active");
    } catch (error) {
      /* private mode: there is nothing to clear */
    }
    /* The dashboard's hand-off flag must go too — EXIT & SAVE is the explicit
       reset of the whole edit session, whatever route re-armed it. */
    try {
      sessionStorage.removeItem("is_admin_editing_mode");
    } catch (error) {
      /* private mode: there is nothing to clear */
    }
    try {
      var url = new URL(window.location.href);
      url.searchParams.delete("editMode");
      window.history.replaceState({}, "", url.pathname + url.search);
    } catch (error) {
      /* history is best-effort; the flag removal above is authoritative */
    }
    window.location.replace("admin-dashboard.html");
  };

  var editSyncRetrying = false;
  var retryPendingSyncFromEditor = async function () {
    if (editSyncRetrying) return { ok: false, skipped: true, error: "Sync retry already in progress." };
    editSyncRetrying = true;
    var retryBtn = document.querySelector("[data-lurei-retry-sync]");
    if (retryBtn) {
      retryBtn.disabled = true;
      retryBtn.textContent = "RETRYING...";
    }
    renderEditSyncStatus({ state: "syncing", pending: store.pendingSync().length });
    var result = null;
    try {
      result = await store.syncNow();
    } catch (error) {
      result = { ok: false, error: String((error && error.message) || error) };
    } finally {
      editSyncRetrying = false;
      var resetBtn = document.querySelector("[data-lurei-retry-sync]");
      if (resetBtn) {
        resetBtn.disabled = false;
        resetBtn.textContent = "RETRY SYNC";
      }
    }
    if (result && result.ok) {
      announce("Live catalogue sync verified on the server.");
    } else {
      announce("Retry failed: " + ((result && result.error) || "Live sync failed."));
    }
    renderEditSyncStatus(store.syncStatus());
    return result;
  };

  var buildEditBar = function () {
    var bar = document.createElement("div");
    bar.className = "lurei-edit-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Storefront edit mode");
    bar.innerHTML =
      '<span class="lurei-edit-bar__pulse" aria-hidden="true"></span>' +
      '<strong class="lurei-edit-bar__title">EDITING LIVE STOREFRONT</strong>' +
      '<span class="lurei-edit-bar__hint">Every change saves to the backup vault, local catalogue and live server</span>' +
      '<span class="lurei-edit-bar__sync" data-lurei-sync-status hidden></span>' +
      '<button class="lurei-edit-bar__retry" type="button" data-lurei-retry-sync hidden>RETRY SYNC</button>' +
      '<button class="lurei-edit-bar__exit" type="button">EXIT &amp; SAVE</button>';

    bar.querySelector(".lurei-edit-bar__exit").addEventListener("click", exitToDashboard);
    bar.querySelector("[data-lurei-retry-sync]").addEventListener("click", retryPendingSyncFromEditor);
    editSyncStatusNode = bar.querySelector("[data-lurei-sync-status]");
    try {
      var syncEl = bar.querySelector("[data-lurei-sync-status]");
      if (syncEl) {
        syncEl.style.marginLeft = "auto";
        syncEl.style.fontSize = "11px";
        syncEl.style.fontWeight = "700";
        syncEl.style.letterSpacing = ".04em";
      }
      var retryEl = bar.querySelector("[data-lurei-retry-sync]");
      if (retryEl) {
        retryEl.style.marginLeft = "8px";
      }
    } catch (styleError) {}
    renderEditSyncStatus(store.syncStatus());
    var lastAnnouncedErrorAt = "";
    window.addEventListener("lurei-sync-status", function (event) {
      var status = event && event.detail ? event.detail : store.syncStatus();
      renderEditSyncStatus(status);
      if (status && status.state === "error" && status.updatedAt && status.updatedAt !== lastAnnouncedErrorAt) {
        lastAnnouncedErrorAt = status.updatedAt;
        announce("Saved locally. Live server sync is queued and retrying automatically in the background.");
      }
    });
    return bar;
  };

  /* ---------------- Add / new product ---------------- */

  var buildFab = function () {
    var fab = document.createElement("button");
    fab.className = "lurei-add-fab";
    fab.type = "button";
    fab.innerHTML = '<span aria-hidden="true">+</span> ADD NEW PRODUCT';
    fab.addEventListener("click", function () {
      openModal();
    });
    return fab;
  };

  /* ---------------- Per-card quick actions ---------------- */

  var cardToolsHTML = function (product) {
    var soldOut = product.outOfStock === true;
    /* Read-only mirror of the storefront pill, and it mirrors it exactly: a
       positive count becomes "STOCK n LEFT", the admin's sold-out flag becomes
       "OUT OF STOCK", and a 0 or absent count produces no chip at all — the
       storefront shows nothing for those, so the editor must not invent a
       label the shopper never sees. */
    var count =
      typeof product.stock === "number" && product.stock > 0 ? product.stock + " LEFT" : "";
    var stockChip =
      soldOut || count
        ? '<span class="lurei-card-stock' + (soldOut ? " is-warn" : "") + '">' +
          (soldOut ? "OUT OF STOCK" : "STOCK " + count) +
        "</span>"
        : "";

    return (
      '<div class="lurei-card-tools" data-lurei-tools>' +
        stockChip +
        '<button class="lurei-card-btn' + (soldOut ? " is-warn" : "") + '" type="button" ' +
          'data-lurei-action="stock" data-id="' + escapeHTML(product.id) + '">' +
          (soldOut ? "RESTOCK" : "REMOVE / OUT OF STOCK") +
        "</button>" +
        '<button class="lurei-card-btn" type="button" ' +
          'data-lurei-action="angle" data-id="' + escapeHTML(product.id) + '" ' +
          'aria-label="Add angle / extra photo to ' + escapeHTML(product.title) + '">' +
          "+ ADD ANGLE / EXTRA PHOTO" +
        "</button>" +
        '<button class="lurei-card-btn" type="button" ' +
          'data-lurei-action="photos" data-id="' + escapeHTML(product.id) + '">' +
          "EDIT PHOTOS / GALLERY" +
        "</button>" +
        '<button class="lurei-card-btn" type="button" ' +
          'data-lurei-action="edit" data-id="' + escapeHTML(product.id) + '">' +
          "EDIT PRICE / DETAILS" +
        "</button>" +
      "</div>"
    );
  };

  var injectTools = function (card, product) {
    if (!card) return;

    var soldOut = product.outOfStock === true;
    var stockBtn = card.querySelector('[data-lurei-action="stock"]');
    var stockLabel = card.querySelector(".lurei-card-stock");

    /* Kept in step with the product on every pass, not just the first. The
       stock state drives both the card treatment and the toolbar wording, and
       neither lives where the toolbar markup can be re-read from. */
    card.classList.toggle("lurei-is-sold-out", soldOut);

    if (stockLabel) {
      var count =
        typeof product.stock === "number" && product.stock > 0
          ? product.stock + " LEFT"
          : "";
      /* Dropped rather than blanked: the chip carries a background, padding and
         a gold rule, so an empty span would leave a stray box on the card. The
         tools block is rebuilt wholesale on the next catalogue render, so the
         chip returns on its own once a count comes back. */
      if (!soldOut && !count) {
        stockLabel.remove();
      } else {
        var label = soldOut ? "OUT OF STOCK" : "STOCK " + count;
        if (stockLabel.textContent !== label) stockLabel.textContent = label;
        stockLabel.classList.toggle("is-warn", soldOut);
      }
    }

    if (stockBtn) {
      /* Only write when something actually changes: this runs from a
         MutationObserver, and re-assigning textContent is itself a mutation
         that would re-trigger the observer forever. */
      var actionLabel = soldOut ? "RESTOCK" : "REMOVE / OUT OF STOCK";
      if (stockBtn.textContent !== actionLabel) stockBtn.textContent = actionLabel;
      stockBtn.classList.toggle("is-warn", soldOut);
      return;
    }

    var media = card.querySelector(".product-card__media") || card;
    var holder = document.createElement("div");
    holder.innerHTML = cardToolsHTML(product);
    media.appendChild(holder.firstElementChild);
  };

  /* ---------------- Inline quick edit ---------------- */

  var buildInlineEditor = function (card, product) {
    var wrap = document.createElement("div");
    wrap.className = "lurei-inline";
    wrap.setAttribute("data-lurei-inline", String(product.id));

    wrap.innerHTML =
      '<div class="lurei-inline__head">QUICK EDIT</div>' +
      '<label class="lurei-field">' +
        '<span class="lurei-field__label">Product name</span>' +
        '<input class="lurei-field__input" type="text" data-lurei-name maxlength="80" value="' +
          escapeHTML(product.title) + '" />' +
      "</label>" +
      '<label class="lurei-field">' +
        '<span class="lurei-field__label">Price (AED)</span>' +
        '<input class="lurei-field__input" type="number" data-lurei-price min="0" step="0.01" value="' +
          escapeHTML(product.price) + '" />' +
      "</label>" +
      '<label class="lurei-field">' +
        '<span class="lurei-field__label">Stock count</span>' +
        '<input class="lurei-field__input" type="number" data-lurei-stock min="0" step="1" value="' +
          (product.stock === null || product.stock === undefined ? "" : escapeHTML(product.stock)) + '" />' +
        '<span class="lurei-field__hint">0 = Unlimited / Available Stock. Use OUT OF STOCK button to toggle availability.</span>' +
      "</label>" +
      '<label class="lurei-field">' +
        '<span class="lurei-field__label">Category</span>' +
        '<select class="lurei-field__input" data-lurei-type>' +
          CATEGORIES.map(function (option) {
            return (
              '<option value="' + option.value + '"' +
              (option.value === product.type ? " selected" : "") + ">" +
              option.label + "</option>"
            );
          }).join("") +
        "</select>" +
      "</label>" +
      '<label class="lurei-field">' +
        '<span class="lurei-field__label">Description <span class="lurei-field__optional">optional</span></span>' +
        '<textarea class="lurei-field__input lurei-field__input--area" data-lurei-desc rows="2" maxlength="180" ' +
          'placeholder="One short line about the piece">' + escapeHTML(product.description || "") + "</textarea>" +
      "</label>" +
      '<div class="lurei-inline__actions">' +
        '<button class="lurei-btn lurei-btn--primary" type="button" data-lurei-save>SAVE</button>' +
        '<button class="lurei-btn" type="button" data-lurei-cancel>CANCEL</button>' +
      "</div>" +
      '<button class="lurei-btn lurei-btn--danger lurei-btn--block" type="button" data-lurei-delete>' +
        "DELETE PRODUCT" +
      "</button>";

    var inlineBusy = false;
    var saveButton = wrap.querySelector("[data-lurei-save]");

    /* Bound to the SAVE click and to Enter, so it takes the event defensively: the
       button is type="button" today, but if this markup ever sits inside a form
       the default submit would navigate the page out from under the save. */
    var save = function (event) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (inlineBusy) return;

      var title = wrap.querySelector("[data-lurei-name]").value.trim();
      var price = Number(wrap.querySelector("[data-lurei-price]").value);
      var type = wrap.querySelector("[data-lurei-type]").value;
      var description = wrap.querySelector("[data-lurei-desc]").value.trim();
      var stockRaw = wrap.querySelector("[data-lurei-stock]").value.trim();

      /* 0 is a valid count and simply means ample stock — it does not take the
         piece off sale, so only a negative or unparseable entry is rejected,
         and an empty box keeps whatever the shelf already said. */
      var stock = null;
      if (stockRaw !== "") {
        stock = Number(stockRaw);
        if (!(stock >= 0)) {
          flashError(wrap, "Stock count must be 0 or more.");
          return;
        }
        stock = Math.floor(stock);
      }

      if (!title) {
        flashError(wrap, "A product needs a name.");
        return;
      }

      /* Price 0 would silently drop the product out of every filter, so it
         is rejected here rather than looking like a successful save. */
      if (!(price > 0)) {
        flashError(wrap, "Enter a price above 0 AED.");
        return;
      }

      inlineBusy = true;
      if (saveButton) {
        saveButton.disabled = true;
        saveButton.textContent = "SAVING...";
      }

/* One write closes the loop: store.update() persists to localStorage and
         notifies subscribers synchronously, and the storefront subscriber
         rebuilds the product grid from that same call - so the card behind this
         form is already showing the new values by the time the line returns.

         editingId is therefore cleared BEFORE the write, not after.
         store.update() runs decorate() as its first subscriber, and that pass
         re-opens the inline form for whichever id is still set - so leaving it
         populated until after the write made SAVE reopen the form it was trying
         to close, which is what made the first click look like it had done
         nothing and needed a second one. Restored on failure so a rejected
         save stays retryable with the values still in the fields. */
      try {
          /* outOfStock is deliberately absent from this patch: saving a count
             must never move the sold-out flag, so the OUT OF STOCK toggle stays
             the only thing that controls it. */
          editingId = null;
          store.update(product.id, {
            title: title,
            price: price,
            category: catalogue.priceBucketFor(price),
            type: type,
            description: description,
            stock: stock,
          });
          /* Idempotent whether or not the grid rebuild already detached this
             form: remove() on an orphaned node is a no-op. */
          closeInline();
          announce('"' + title + '" saved locally — syncing to the live server.');
        } catch (error) {
          editingId = product.id;
          inlineBusy = false;
          if (saveButton) {
            saveButton.disabled = false;
            saveButton.textContent = "SAVE";
          }
          flashError(wrap, error.message);
        }
    };

    var closeInline = function () {
      editingId = null;
      if (card) card.classList.remove("lurei-is-editing");
      wrap.remove();
    };

    wrap.querySelector("[data-lurei-save]").addEventListener("click", save);
    wrap.querySelector("[data-lurei-cancel]").addEventListener("click", closeInline);

    wrap.querySelector("[data-lurei-delete]").addEventListener("click", function (clickEvent) {
      var deleteButton = clickEvent.currentTarget;
      if (inlineBusy || (deleteButton && deleteButton.disabled)) return;
      if (!window.confirm(
        'Remove "' + product.title + '" from the storefront?\n\n' +
        "It leaves the storefront immediately, a snapshot is saved in the Storage Vault, and its full record stays in the Recycle Bin until you permanently delete it from the Admin Dashboard."
      )) {
        return;
      }
      inlineBusy = true;
      if (deleteButton) deleteButton.disabled = true;
      try {
        store.remove(product.id);
        announce('"' + product.title + '" removed from the storefront — live server sync queued.');
      } catch (error) {
        inlineBusy = false;
        if (deleteButton) deleteButton.disabled = false;
        flashError(wrap, error.message);
      }
    });

    wrap.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && event.target.tagName !== "TEXTAREA") {
        event.preventDefault();
        save(event);
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeInline();
      }
    });

    return wrap;
  };

  /* ---------------- Add-product modal ---------------- */

  var modal = null;
  var modalSubmitting = false;

  /* Datalist suggestions for the category combo (fixed + created customs),
     HTML-escaped with this scope's own escapeHTML. */
  var categoryDatalistHTML = function () {
    return catalogue.categorySuggestionLabels().map(function (label) {
      return '<option value="' + escapeHTML(label) + '"></option>';
    }).join("");
  };

  var refreshCategoryDatalist = function () {
    if (!modal) return;
    var list = modal.querySelector("#lurei-category-list");
    if (list) list.innerHTML = categoryDatalistHTML();
  };

  var buildModal = function () {
    var host = document.createElement("div");
    host.className = "lurei-modal";
    host.hidden = true;

    host.innerHTML =
      '<div class="lurei-modal__scrim" data-lurei-close></div>' +
      '<div class="lurei-modal__card" role="dialog" aria-modal="true" aria-labelledby="lurei-modal-title">' +
        '<header class="lurei-modal__head">' +
          '<div>' +
            '<h2 class="lurei-modal__title" id="lurei-modal-title">Add New Product</h2>' +
            '<p class="lurei-modal__subtitle">It appears on the live storefront the moment you publish.</p>' +
          "</div>" +
          '<button class="lurei-modal__close" type="button" data-lurei-close aria-label="Close">' +
            '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>' +
          "</button>" +
        "</header>" +
        '<form class="lurei-modal__body" novalidate>' +
          '<div class="lurei-modal__row">' +
            '<div class="lurei-upload lurei-upload--multi" data-lurei-drop>' +
              '<input class="lurei-upload__input" type="file" accept="image/*" multiple data-lurei-file aria-label="Upload product images" />' +
              '<div class="lurei-upload__grid" data-lurei-preview></div>' +
              '<div class="lurei-upload__meta">' +
                '<span class="lurei-upload__label">Product images</span>' +
                '<span class="lurei-upload__hint" data-lurei-filename>Tap + to upload photos</span>' +
                '<button class="lurei-upload__more" type="button" data-lurei-add-more>+ Add Angle / Extra Photo</button>' +
                '<span class="lurei-upload__urlrow">' +
                  '<input class="lurei-upload__url" type="url" data-lurei-url placeholder="Paste an image URL (https://...)" />' +
                  '<button class="lurei-upload__urladd" type="button" data-lurei-url-add>ADD URL</button>' +
                "</span>" +
              "</div>" +
            "</div>" +
            '<div class="lurei-modal__fields">' +
              '<label class="lurei-field">' +
                '<span class="lurei-field__label">Product name</span>' +
                '<input class="lurei-field__input" type="text" data-lurei-name maxlength="80" placeholder="e.g. Solitaire Gold Ring" required />' +
              "</label>" +
              '<label class="lurei-field">' +
                '<span class="lurei-field__label">Price (AED)</span>' +
                '<input class="lurei-field__input" type="number" data-lurei-price min="0" step="0.01" placeholder="45.00" required />' +
              "</label>" +
              '<label class="lurei-field">' +
                '<span class="lurei-field__label">Stock count</span>' +
                '<input class="lurei-field__input" type="number" data-lurei-stock min="0" step="1" placeholder="3" />' +
                '<span class="lurei-field__hint">0 = Unlimited / Available Stock. Use OUT OF STOCK button to toggle availability.</span>' +
              "</label>" +
              '<label class="lurei-field">' +
                '<span class="lurei-field__label">Category</span>' +
                '<input class="lurei-field__input" type="text" data-lurei-type-input list="lurei-category-list" maxlength="40" placeholder="Select or type a category (e.g. Dresses)" autocomplete="off" />' +
                '<datalist id="lurei-category-list">' +
                  categoryDatalistHTML() +
                "</datalist>" +
              "</label>" +
              '<label class="lurei-field">' +
                '<span class="lurei-field__label">Description <span class="lurei-field__optional">optional</span></span>' +
                '<textarea class="lurei-field__input lurei-field__input--area" data-lurei-desc rows="2" maxlength="180" placeholder="One short line about the piece"></textarea>' +
              "</label>" +
            "</div>" +
          "</div>" +
          '<p class="lurei-modal__error" data-lurei-error hidden></p>' +
          '<footer class="lurei-modal__foot">' +
            '<button class="lurei-btn" type="button" data-lurei-close>CANCEL</button>' +
            '<button class="lurei-btn lurei-btn--primary" type="submit">CONFIRM &amp; PUBLISH PRODUCT</button>' +
          "</footer>" +
        "</form>" +
      "</div>";

    document.body.appendChild(host);
    return host;
  };

  var openModal = function (product) {
    if (!modal) return;
    var editing = product ? byId(product.id) : null;

    lastFocus = document.activeElement;
    modalTargetId = editing ? editing.id : null;
    modal.hidden = false;
    document.body.classList.add("lurei-modal-open");
    clearErrorBanner(modal);
    pendingImages = [];
    refreshCategoryDatalist();

    /* Edit flow: prefill every row from the live record. All modal fields
       exist on both flows, so prefill is safe. */
    if (editing) {
      var nameField = modal.querySelector("[data-lurei-name]");
      var priceField = modal.querySelector("[data-lurei-price]");
      var typeField = modal.querySelector("[data-lurei-type-input]");
      var descField = modal.querySelector("[data-lurei-desc]");
      var stockField = modal.querySelector("[data-lurei-stock]");
      if (nameField) nameField.value = editing.title || "";
      if (priceField) {
        priceField.value = typeof editing.price === "number" ? String(editing.price) : "";
      }
      if (typeField) typeField.value = editing.type || "";
      if (descField) descField.value = editing.description || "";
      if (stockField) {
        stockField.value = typeof editing.stock === "number" ? String(editing.stock) : "";
      }
      productGallery(editing).forEach(function (src) {
        if (pendingImages.indexOf(src) === -1) pendingImages.push(src);
      });
    }

    var heading = modal.querySelector("#lurei-modal-title");
    var subtitle = modal.querySelector(".lurei-modal__subtitle");
    var submitBtn = modal.querySelector('[type="submit"]');
    if (heading) heading.textContent = editing ? "Edit Product Photos" : "Add New Product";
    if (subtitle) {
      subtitle.textContent = editing
        ? "Drop in extra angles, reorder or remove shots — every change goes live at once."
        : "It appears on the live storefront the moment you publish.";
    }
    if (submitBtn) submitBtn.textContent = editing ? "SAVE CHANGES" : "CONFIRM & PUBLISH PRODUCT";

    renderPreview();
    var first = modal.querySelector("[data-lurei-name]");
    if (first) first.focus();
  };

  var closeModal = function () {
    if (!modal) return;
    modalSubmitting = false;
    modal.hidden = true;
    document.body.classList.remove("lurei-modal-open");
    var submitBtn = modal.querySelector('[type="submit"]');
    if (submitBtn) submitBtn.disabled = false;
    var form = modal.querySelector("form");
    if (form) form.reset();
    clearErrorBanner(modal);
    pendingImages = [];
    modalTargetId = null;
    renderPreview();
    if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  };

  var renderPreview = function () {
    if (!modal) return;
    var preview = modal.querySelector("[data-lurei-preview]");
    var filename = modal.querySelector("[data-lurei-filename]");
    var drop = modal.querySelector("[data-lurei-drop]");
    if (!preview || !filename) return;

    preview.replaceChildren();

    pendingImages.forEach(function (src, index) {
      var cell = document.createElement("div");
      cell.className = "lurei-upload__thumb";
      cell.setAttribute("data-lurei-thumb", String(index));

      var img = document.createElement("img");
      img.src = src;
      img.alt = "";
      img.decoding = "async";
      cell.appendChild(img);

      if (index === 0) {
        var tag = document.createElement("span");
        tag.className = "lurei-upload__main";
        tag.textContent = "Main";
        cell.appendChild(tag);
      }

      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "lurei-upload__remove";
      remove.setAttribute("data-lurei-remove", String(index));
      remove.setAttribute("aria-label", "Remove photo " + (index + 1));
      remove.innerHTML = "&times;";
      cell.appendChild(remove);

      preview.appendChild(cell);
    });

    /* The + tile stays last and is always present, so the panel can accept a
       first upload and every additional one from the same affordance. */
    var add = document.createElement("button");
    add.type = "button";
    add.className = "lurei-upload__add";
    add.setAttribute("data-lurei-add", "");
    add.setAttribute("aria-label", "Add another photo");
    add.innerHTML = '<span aria-hidden="true">+</span>';
    preview.appendChild(add);

    if (drop) drop.classList.toggle("is-ready", pendingImages.length > 0);

    filename.textContent = pendingImages.length
      ? pendingImages.length + (pendingImages.length === 1 ? " photo ready" : " photos ready")
      : "Tap + to upload photos";
  };

  /* ---------------- HD WebP compression engine ---------------- */

  var webpSupport = null;

  var canEncodeWebP = function () {
    if (webpSupport !== null) return webpSupport;

    try {
      var probe = document.createElement("canvas");
      probe.width = 1;
      probe.height = 1;
      webpSupport = probe.toDataURL("image/webp", 0.8).indexOf("data:image/webp") === 0;
      probe.width = 0;
      probe.height = 0;
    } catch (error) {
      webpSupport = false;
    }

    return webpSupport;
  };

  var dataUrlBytes = function (dataUrl) {
    var comma = String(dataUrl || "").indexOf(",");
    if (comma === -1) return 0;

    var base64 = String(dataUrl).slice(comma + 1);
    var padding = 0;
    if (base64.slice(-2) === "==") padding = 2;
    else if (base64.slice(-1) === "=") padding = 1;

    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  };

  var encodeCanvasAt = function (image, edge, quality) {
    var sourceWidth = Number(image.naturalWidth || image.width) || 0;
    var sourceHeight = Number(image.naturalHeight || image.height) || 0;
    if (!sourceWidth || !sourceHeight) return null;
    var scale = Math.min(1, edge / Math.max(sourceWidth, sourceHeight));
    var width = Math.max(1, Math.round(sourceWidth * scale));
    var height = Math.max(1, Math.round(sourceHeight * scale));
    var canvas = null;

    try {
      canvas = document.createElement("canvas");
      if (!canvas) return null;
      canvas.width = width;
      canvas.height = height;

      var ctx = canvas.getContext("2d");
      if (!ctx) return null;

      ctx.imageSmoothingEnabled = true;
      try {
        ctx.imageSmoothingQuality = "high";
      } catch (smoothingError) {}

      ctx.fillStyle = "#FAF8F5";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);

      var mimes = canEncodeWebP()
        ? ["image/webp", "image/jpeg"]
        : ["image/jpeg", "image/png"];
      var best = null;

      for (var m = 0; m < mimes.length; m++) {
        var mime = mimes[m];
        var dataUrl = "";
        try {
          dataUrl = canvas.toDataURL(mime, quality);
        } catch (mimeError) {
          dataUrl = "";
        }
        if (
          typeof dataUrl !== "string" ||
          dataUrl.indexOf("data:" + mime) !== 0
        ) {
          continue;
        }
        var comma = dataUrl.indexOf(",");
        if (comma < 0 || comma >= dataUrl.length - 8) continue;
        var attempt = {
          dataUrl: dataUrl,
          bytes: dataUrlBytes(dataUrl),
          width: width,
          height: height,
        };
        if (!attempt.bytes) continue;
        /* WebP is the preferred HD format; JPEG/PNG are only fallbacks when
           the browser refuses or cannot encode WebP on canvas. */
        if (mime === "image/webp") return attempt;
        if (!best || attempt.bytes < best.bytes) best = attempt;
      }

      return best;
    } catch (encodeError) {
      return null;
    } finally {
      if (canvas) {
        try {
          canvas.width = 0;
          canvas.height = 0;
        } catch (releaseError) {}
      }
    }
  };

  /* Progressive compressor: starts at 1200px / 0.80 HD WebP, eases quality
     down to 0.45, then shrinks the bounding box step by step and finally
     runs dense ultra-light passes down to tiny thumbnails. The first valid
     result under IMAGE_DATA_URL_SAFE_CHARS wins; if none fits (for example a
     canvas blocked by an SVG/tainted source or memory pressure), the best
     still-valid result under the backend's upload ceiling is returned so it
     can be hosted in Drive instead of blocking the publish. */
  var compressImageToTarget = function (image) {
    var maxEdge = Math.max(64, Number(catalogue.maxImageEdge) || MAX_IMAGE_EDGE);
    var targetBytes = Number(catalogue.imageTargetMaxBytes) || IMAGE_TARGET_MAX_BYTES;
    var startQuality = Number(catalogue.imageQuality) || IMAGE_QUALITY;
    var minQuality = Number(catalogue.imageMinQuality) || IMAGE_MIN_QUALITY;
    var ultraEdge = Math.max(32, Number(catalogue.ultraLightImageEdge) || ULTRA_LIGHT_IMAGE_EDGE);
    var ultraQuality = Number(catalogue.imageUltraQuality) || IMAGE_ULTRA_QUALITY;
    var safeChars = safeImageDataUrlChars();
    var uploadMaxChars = maxImageDataUrlChars();
    var bestSafe = null;
    var bestFallback = null;
    var failures = 0;
    var abortEncoding = false;

    var isUsableAttempt = function (attempt) {
      return !!(
        attempt &&
        typeof attempt.dataUrl === "string" &&
        attempt.dataUrl.indexOf("data:image/") === 0 &&
        attempt.bytes > 0
      );
    };

    /* Returns true when a safe attempt fitted, false when a valid attempt was
       too large, or -1 when encoding itself failed (skip to a smaller edge). */
    var tryEncode = function (edge, quality) {
      if (abortEncoding) return -1;
      var attempt = null;
      try {
        attempt = encodeCanvasAt(image, edge, quality);
      } catch (encodeError) {
        attempt = null;
      }
      if (!isUsableAttempt(attempt)) {
        failures += 1;
        if (failures >= 8) abortEncoding = true;
        return -1;
      }
      failures = 0;
      if (attempt.dataUrl.length <= safeChars) {
        if (!bestSafe || attempt.bytes < bestSafe.bytes) bestSafe = attempt;
        return true;
      }
      if (
        attempt.dataUrl.length <= uploadMaxChars &&
        (!bestFallback || attempt.bytes < bestFallback.bytes)
      ) {
        bestFallback = attempt;
      }
      return false;
    };

    var qualities = [];
    for (var q = startQuality; q >= minQuality - 0.001; q -= 0.05) {
      qualities.push(Math.max(minQuality, Math.round(q * 100) / 100));
    }
    if (qualities.indexOf(minQuality) === -1) qualities.push(minQuality);

    var primaryEdges = [];
    var edgeCursor = maxEdge;
    while (edgeCursor > ultraEdge) {
      primaryEdges.push(edgeCursor);
      var nextEdge = Math.max(ultraEdge, Math.round(edgeCursor * 0.82));
      if (nextEdge >= edgeCursor) break;
      edgeCursor = nextEdge;
    }
    primaryEdges.push(ultraEdge);

    for (var e = 0; e < primaryEdges.length && !abortEncoding; e++) {
      for (var qIndex = 0; qIndex < qualities.length && !abortEncoding; qIndex++) {
        var primaryResult = tryEncode(primaryEdges[e], qualities[qIndex]);
        if (primaryResult === -1) break;
        if (primaryResult === true && bestSafe.bytes <= targetBytes) {
          return bestSafe.dataUrl;
        }
      }
    }

    if (bestSafe) return bestSafe.dataUrl;

    /* Dense emergency grid: tiny dimensions with very low quality almost
       always fit unless the browser cannot encode a canvas at all. */
    var emergencyEdges = [640, 520, 420, 340, 280, 220, 180, 145, 115, 90, 70, 54, 40, 30, 22, 16, 10, 6];
    var emergencyQualities = [ultraQuality, 0.3, 0.25, 0.2, 0.15, 0.11, 0.08, 0.05, 0.03, 0.01];
    for (var ee = 0; ee < emergencyEdges.length && !abortEncoding; ee++) {
      for (var eq = 0; eq < emergencyQualities.length && !abortEncoding; eq++) {
        var emergencyResult = tryEncode(emergencyEdges[ee], emergencyQualities[eq]);
        if (emergencyResult === -1) break;
        if (emergencyResult === true) return bestSafe.dataUrl;
      }
    }

    if (bestSafe) return bestSafe.dataUrl;
    if (bestFallback) return bestFallback.dataUrl;
    return null;
  };

  var loadImageFile = function (file) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      var objectUrl = null;
      var finished = false;

      var settle = function (error) {
        if (finished) return;
        finished = true;

        if (objectUrl) {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch (revokeError) {}
          objectUrl = null;
        }

        if (error) reject(error);
        else resolve(image);
      };

      image.onload = function () {
        if (!image.naturalWidth || !image.naturalHeight) {
          settle(new Error("That file is not a usable image."));
          return;
        }
        settle(null);
      };

      image.onerror = function () {
        settle(new Error("That file is not a usable image."));
      };

      if (
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        try {
          objectUrl = URL.createObjectURL(file);
          image.src = objectUrl;
          return;
        } catch (error) {
          objectUrl = null;
        }
      }

      var reader = new FileReader();

      reader.onerror = function () {
        settle(new Error("That image could not be read. Try a different file."));
      };

      reader.onload = function () {
        image.src = reader.result;
      };

      reader.readAsDataURL(file);
    });
  };

  var readFileAsDataUrl = function (file) {
    return new Promise(function (resolve, reject) {
      try {
        var reader = new FileReader();
        reader.onload = function () {
          resolve(String(reader.result || ""));
        };
        reader.onerror = function () {
          reject(new Error("That image could not be read. Try a different file."));
        };
        reader.readAsDataURL(file);
      } catch (error) {
        reject(new Error("That image could not be read. Try a different file."));
      }
    });
  };

  /* Uploads a valid oversized data URL to the public Drive folder through the
     backend. Returns "" when admin auth is unavailable or hosting fails, so
     the caller can keep the complete data URL for background sync to host. */
  var hostFallbackImage = function (dataUrl) {
    return new Promise(function (resolve) {
      var backend = window.LureiBackend;
      if (
        !backend ||
        typeof backend.isConfigured !== "function" ||
        !backend.isConfigured() ||
        typeof backend.hostImage !== "function" ||
        typeof backend.getToken !== "function" ||
        !backend.getToken()
      ) {
        resolve("");
        return;
      }
      try {
        Promise.resolve(backend.hostImage(dataUrl)).then(
          function (result) {
            var hosted =
              result && typeof result === "object"
                ? String(result.url || result.image || result.hostedUrl || "").trim()
                : "";
            resolve(/^https:\/\//i.test(hosted) ? hosted : "");
          },
          function () {
            resolve("");
          }
        );
      } catch (error) {
        resolve("");
      }
    });
  };

  var isUploadShape = function (value, maxChars) {
    return !!(
      typeof value === "string" &&
      value.indexOf("data:image/") === 0 &&
      value.length <= maxChars &&
      value.indexOf(",") > 0
    );
  };

  var isValidUploadValue = function (value, maxChars) {
    if (!isUploadShape(value, maxChars)) return false;
    if (catalogue && typeof catalogue.isValidImageDataUrl === "function") {
      try {
        return catalogue.isValidImageDataUrl(value);
      } catch (error) {
        return false;
      }
    }
    return true;
  };

  var readImageAsDataURL = function (file) {
    if (!file || !/^image\//.test(file.type)) {
      return Promise.reject(new Error("Please choose an image file (JPG, PNG or WebP)."));
    }
    var maxChars = maxImageDataUrlChars();
    var safeChars = safeImageDataUrlChars();

    var rawFallback = function () {
      return readFileAsDataUrl(file).then(function (rawDataUrl) {
        if (!isValidUploadValue(rawDataUrl, maxChars)) {
          throw new Error(
            "That image could not be prepared for upload. Try a smaller JPG, PNG or WebP photo."
          );
        }
        if (rawDataUrl.length <= safeChars) return rawDataUrl;
        return hostFallbackImage(rawDataUrl).then(function (hosted) {
          return hosted || rawDataUrl;
        });
      });
    };

    return loadImageFile(file).then(
      function (image) {
        var compressed = null;
        try {
          compressed = compressImageToTarget(image);
        } catch (compressError) {
          compressed = null;
        }
        if (isUploadShape(compressed, maxChars)) {
          if (compressed.length <= safeChars) return compressed;
          /* Over the inline Sheets cell cap: try an immediate Drive upload;
             if that is unavailable, return the complete data URL and let the
             backend host it during live sync instead of blocking publish. */
          return hostFallbackImage(compressed).then(function (hosted) {
            return hosted || compressed;
          });
        }
        return rawFallback();
      },
      function (loadError) {
        return rawFallback().catch(function () {
          throw loadError;
        });
      }
    );
  };

  var readImageBatch = function (files) {
    return Promise.all(
      files.map(function (file) {
        return readImageAsDataURL(file).then(
          function (value) {
            return { ok: true, value: value };
          },
          function (error) {
            return { ok: false, error: error };
          }
        );
      })
    ).then(function (results) {
      var values = [];
      var firstError = null;
      results.forEach(function (result) {
        if (result.ok && result.value) values.push(result.value);
        else if (!firstError) firstError = result.error || new Error("That image could not be read.");
      });
      return { values: values, error: firstError };
    });
  };

  /* Reads one or many chosen/dropped files and appends each usable photo to
     the staged gallery. Non-image entries are ignored and a partial batch
     failure still lands every valid photo, preserving already staged images. */
  var handleFiles = function (fileList, previewHost, errorHost) {
    clearErrorBanner(errorHost);
    var files = Array.prototype.slice.call(fileList || []).filter(function (file) {
      return file && /^image\//.test(file.type);
    });

    if (!files.length) {
      var error = new Error("Please choose an image file (JPG, PNG or WebP).");
      showErrorBanner(errorHost, error.message);
      return Promise.reject(error);
    }

    return readImageBatch(files).then(function (batch) {
      if (!batch.values.length) {
        var failure = batch.error || new Error("That image could not be read. Try a different file.");
        showErrorBanner(errorHost, failure.message || String(failure));
        throw failure;
      }
      batch.values.forEach(function (dataURL) {
        if (dataURL && pendingImages.indexOf(dataURL) === -1) pendingImages.push(dataURL);
      });
      clearErrorBanner(errorHost);
      renderPreview();
      if (previewHost) previewHost.classList.add("is-ready");
      return batch.values;
    });
  };

  /* ---------------- Toast ---------------- */

  var toast = null;
  var toastTimer = null;

  var announce = function (message) {
    if (!toast) {
      toast = document.createElement("p");
      /* Deliberately not .lurei-toast: the storefront toast helper in
         script.js adopts the first element with that class, and two owners
         for one node would make them fight over the text. */
      toast.className = "lurei-edit-toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.body.appendChild(toast);
    }

    toast.textContent = message;

    /* The class flip has to land a frame after the text, otherwise the
       browser coalesces both mutations and the fade-in never plays. Some
       embedded webviews and headless environments have no rAF, and this is
       the last thing wireEditMode() does -- an unguarded call there would
       abort the mount after the overlay was already in the DOM. */
    var reveal = function () {
      toast.classList.add("is-visible");
    };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(reveal);
    } else {
      setTimeout(reveal, 16);
    }

    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.classList.remove("is-visible");
    }, 3200);
  };

  var flashError = function (host, message) {
    var target = host.querySelector("[data-lurei-error]");
    if (!target) {
      announce(message);
      return;
    }
    target.textContent = message;
    target.hidden = false;
  };

  /* ---------------- Wiring ---------------- */

  /* Last known good count per piece, kept only for this editing session so the
     one-click RESTOCK can return a shelf to the number it held before. */
  var lastKnownStock = {};
  var DEFAULT_RESTOCK = 3;

  var openInline = function (card, product) {
    if (editingId !== null && String(editingId) !== String(product.id)) {
      var open = grid.querySelector("[data-lurei-inline]");
      if (open) open.remove();
      editingId = null;
    }

    editingId = product.id;
    card.classList.add("lurei-is-editing");

    var media = card.querySelector(".product-card__media") || card;
    var existing = media.querySelector("[data-lurei-inline]");
    if (existing) existing.remove();
    media.appendChild(buildInlineEditor(card, product));

    var nameField = media.querySelector("[data-lurei-name]");
    if (nameField) nameField.focus();
  };

var onGridClick = function (event) {
    var action = event.target.closest("[data-lurei-action]");
    if (!action) return;
    if (action.disabled || action.getAttribute("aria-busy") === "true") return;

    var id = action.getAttribute("data-id");
    var product = byId(id);
    if (!product) {
      announce("That product is no longer in the catalogue.");
      return;
    }

    var card = action.closest(".product-card");

    event.preventDefault();
    event.stopPropagation();

    if (action.getAttribute("data-lurei-action") === "edit") {
      if (card) openInline(card, product);
      return;
    }

    if (action.getAttribute("data-lurei-action") === "angle") {
      if (card) openAnglePanel(card, product);
      return;
    }

    if (action.getAttribute("data-lurei-action") === "photos") {
      openModal(product);
      return;
    }

    /* This button is the only thing that may set or clear the sold-out flag. The
       count still moves with it so a restock brings the previous number back
       rather than an arbitrary one, but the 0 written below is just a count —
       the flag rides alongside it explicitly. */
    if (product.outOfStock === true) {
      if (!window.confirm('Bring "' + product.title + '" back into stock?')) return;
      var restore = typeof product.stock === "number" && product.stock > 0
        ? product.stock
        : lastKnownStock[product.id] || DEFAULT_RESTOCK;
      action.disabled = true;
      action.setAttribute("aria-busy", "true");
      try {
        store.setStock(product.id, restore, false);
        lastKnownStock[product.id] = restore;
        announce('"' + product.title + '" is back in stock (' + restore + " left) — syncing to the live server.");
      } catch (error) {
        action.disabled = false;
        action.removeAttribute("aria-busy");
        announce(error.message);
      }
      return;
    }

    if (!window.confirm('Take "' + product.title + '" out of stock? Customers will see it as sold out.')) {
      return;
    }

    action.disabled = true;
    action.setAttribute("aria-busy", "true");
    try {
      if (typeof product.stock === "number" && product.stock > 0) {
        lastKnownStock[product.id] = product.stock;
      }
      store.setStock(product.id, 0, true);
      announce('"' + product.title + '" marked out of stock — syncing to the live server.');
    } catch (error) {
      action.disabled = false;
      action.removeAttribute("aria-busy");
      announce(error.message);
    }
  };

  var onModalSubmit = function (event) {
    event.preventDefault();
    if (modalSubmitting) return;

    var errorHost = modal.querySelector("[data-lurei-error]");
    clearErrorBanner(errorHost);

    var title = modal.querySelector("[data-lurei-name]").value.trim();
    var price = Number(modal.querySelector("[data-lurei-price]").value);
    /* Combo text resolved via the catalogue API to a stored value: fixed
       slug for known names, UPPERCASE key for new customs (registered on
       first use). */
    var resolved = catalogue.resolveCategoryValue(modal.querySelector("[data-lurei-type-input]").value);
    var type = resolved.value;
    var description = modal.querySelector("[data-lurei-desc]").value.trim();
    /* An empty box means "nobody counted", which is kept as null rather than 0
       so a new piece is never born sold out. */
    var stockRaw = modal.querySelector("[data-lurei-stock]").value.trim();

    if (!type) {
      showErrorBanner(errorHost, "Please choose or type a category (e.g. Dresses).");
      return;
    }

    var submitBtn = modal.querySelector('[type="submit"]');
    modalSubmitting = true;
    if (submitBtn) submitBtn.disabled = true;
    try {
      var payload = {
        title: title,
        price: price,
        category: catalogue.priceBucketFor(price),
        type: type,
        description: description,
        image: pendingImages[0] || "",
        images: pendingImages.slice(),
        stock: stockRaw === "" ? null : Number(stockRaw),
      };
      var editingTarget = modalTargetId === null ? null : byId(modalTargetId);
      modalTargetId = null;

      if (editingTarget) {
        store.update(editingTarget.id, payload);
        closeModal();
        announce('"' + payload.title + '" saved locally — syncing to the live server.');
        return;
      }

      var created = store.add(payload);

      /* New customs append their nav tab only after the product saved: a
         window event bridges the edit-mode scope to the storefront scope. */
      if (resolved.isNew) {
        try {
          window.dispatchEvent(
            new CustomEvent("lurei:category-created", { detail: { key: resolved.value } })
          );
        } catch (tabError) {}
      }

      closeModal();
      announce('"' + created.title + '" saved to the backup vault — syncing to the live storefront.');
    } catch (error) {
      modalSubmitting = false;
      if (submitBtn) submitBtn.disabled = false;
      if (editingTarget) modalTargetId = editingTarget.id;
      showErrorBanner(errorHost, error.message);
    }
  };

  var wireModal = function () {
    modal.addEventListener("click", function (event) {
      if (event.target.closest("[data-lurei-close]")) closeModal();
    });

    modal.addEventListener("submit", onModalSubmit);

    modal.addEventListener("keydown", function (event) {
      if (event.key === "Escape") closeModal();
    });

    var drop = modal.querySelector("[data-lurei-drop]");
    var file = modal.querySelector("[data-lurei-file]");
    var preview = modal.querySelector("[data-lurei-preview]");
    var errorHost = modal.querySelector("[data-lurei-error]");

    var accept = function (chosen) {
      if (!chosen || !chosen.length) return;
      clearErrorBanner(errorHost);
      handleFiles(chosen, drop, errorHost).catch(function () {
        /* already surfaced in the modal */
      });
    };

    file.addEventListener("change", function () {
      accept(file.files);
      /* Reset so re-selecting the same file still fires change next time. */
      file.value = "";
    });

    /* "+ Add Angle / Extra Photo" simply opens the same multi-photo picker. */
    var addMore = modal.querySelector("[data-lurei-add-more]");
    if (addMore) {
      addMore.addEventListener("click", function () {
        clearErrorBanner(errorHost);
        file.click();
      });
    }

    /* URL row: external image links join the staged gallery without a device
       upload, which is how owners re-use stock photography or CDN images. */
    var urlField = modal.querySelector("[data-lurei-url]");
    var urlAdd = modal.querySelector("[data-lurei-url-add]");
    if (urlAdd && urlField) {
      urlAdd.addEventListener("click", function () {
        clearErrorBanner(errorHost);
        var src = String(urlField.value || "").trim();
        if (!src || !REMOTE_SRC.test(src)) {
          showErrorBanner(errorHost, "That does not look like an image URL. It should start with https://.");
          urlField.focus();
          return;
        }
        urlField.value = "";
        if (pendingImages.indexOf(src) === -1) pendingImages.push(src);
        clearErrorBanner(errorHost);
        renderPreview();
      });
      urlField.addEventListener("keydown", function (eventThumb) {
        if (eventThumb.key === "Enter") {
          eventThumb.preventDefault();
          urlAdd.click();
        }
      });
    }

    /* The + tile opens the picker for extra photos; the x on a tile drops just
       that one. Both stop the click here so the panel-wide handler below does
       not open the picker as well. */
    /* While editing an existing product the x badge is not merely staging:
       it writes the trimmed gallery straight through store.update(), which
       persists to localStorage (chunked) and the IndexedDB mirror in the same
       tick, so a stray CANCEL never resurrects a photo the owner deleted.
       Deleting the primary promotes the next shot automatically because the
       patch always sets image to images[0]. Removing every photo leaves
       image "" / images [] — the storefront then falls back to the default
       product frame, and a compiled-in product keeps its built-in gallery
       (layer() never blanks originals with empty overrides). */
    var commitGalleryToStore = function (gallery) {
      if (modalTargetId === null) return true;
      var target = byId(modalTargetId);
      if (!target) return true;
      try {
        store.update(target.id, {
          image: gallery.length ? gallery[0] : "",
          images: gallery.slice(),
        });
        return true;
      } catch (error) {
        flashError(modal, error.message);
        return false;
      }
    };

    var onThumbRemove = function (remove) {
      var index = Number(remove.getAttribute("data-lurei-remove"));
      if (!(index >= 0 && index < pendingImages.length)) return;

      pendingImages.splice(index, 1);
      renderPreview();

      if (commitGalleryToStore(pendingImages)) {
        announce(
          modalTargetId === null
            ? "Photo staged out."
            : "Photo removed locally — syncing to the live server (" +
              pendingImages.length +
              (pendingImages.length === 1 ? " photo left" : " photos left") +
              ")."
        );
      }
    };

    preview.addEventListener("click", function (event) {
      var remove = event.target.closest("[data-lurei-remove]");
      if (remove) {
        event.preventDefault();
        event.stopPropagation();
        onThumbRemove(remove);
        return;
      }

      if (event.target.closest("[data-lurei-add]")) {
        event.stopPropagation();
        file.click();
      }
    });

    /* Clicking the panel chrome (not the thumbnail grid, which owns its own
       + / x buttons) opens the picker. The file input is visually hidden, so
       this is what makes a first, empty upload possible. */
    var fileDragged = false;

    drop.addEventListener("click", function (event) {
      if (fileDragged) return;
      if (event.target === file) return;
      if (event.target.closest("[data-lurei-preview]")) return;
      file.click();
    });

    drop.addEventListener("dragover", function (event) {
      event.preventDefault();
      fileDragged = true;
      drop.classList.add("is-dragging");
    });

    drop.addEventListener("dragleave", function () {
      fileDragged = false;
      drop.classList.remove("is-dragging");
    });

    drop.addEventListener("drop", function (event) {
      event.preventDefault();
      fileDragged = false;
      drop.classList.remove("is-dragging");

      var dropped = event.dataTransfer && event.dataTransfer.files;
      accept(dropped);
    });
  };

  var wireEditMode = function () {
    var bar = buildEditBar();
    barEl = bar;
    document.body.appendChild(bar);
    document.body.classList.add("lurei-edit-mode");

    var host = grid.closest(".container") || grid.parentNode;
    fabEl = buildFab();
    host.insertBefore(fabEl, grid);
    modal = buildModal();
    wireModal();

    grid.addEventListener("click", onGridClick);

    /* The catalogue re-renders on every change, so the overlays are
       re-applied by watching the grid rather than by re-injecting them at
       each call site. An open inline editor survives the rebuild because
       editingId is remembered here. */
    var decorate = function () {
      var cards = grid.querySelectorAll(".product-card");
      Array.prototype.forEach.call(cards, function (card) {
        var id = card.getAttribute("data-product-id");
        var product = id === null ? null : byId(id);
        if (product) injectTools(card, product);
      });

      if (editingId !== null) {
        var editing = byId(editingId);
        var target = editing
          ? grid.querySelector('.product-card[data-product-id="' + String(editingId) + '"]')
          : null;
        if (editing && target && !target.querySelector("[data-lurei-inline]")) {
          openInline(target, editing);
        }
        if (!editing) editingId = null;
      }

      /* Same reopen pattern for the "+" angle panel: an upload/add/save refreshes
         the whole grid, so re-attach the panel to the rebuilt card. */
      if (angleId !== null) {
        var angling = byId(angleId);
        var angleTarget = angling
          ? grid.querySelector('.product-card[data-product-id="' + String(angleId) + '"]')
          : null;
        if (angling && angleTarget && !angleTarget.querySelector("[data-lurei-angle]")) {
          openAnglePanel(angleTarget, angling);
        }
        if (!angling) angleId = null;
      }
    };

    observer = new MutationObserver(decorate);
    observer.observe(grid, { childList: true, subtree: true });

    /* The catalogue can also move without the grid being rebuilt — most
       importantly when script.js hands over the built-in defaults after the
       overlay has already mounted. Watching the store too means the quick
       actions appear either way; decorate() is idempotent, so running it from
       both sources is safe. */
    unsubscribe = catalogue.subscribe(decorate);

    decorate();

    announce("Storefront edit mode is on. Changes save instantly.");
  };

  /* Removes every piece of editor chrome and detaches every listener. Used by
     the force path so a fresh edit session always starts from a clean slate:
     no duplicate bar/FAB/modal, no second observer or store subscription, and
     no stale inline editors or card toolbars left over from a previous mount
     (including one restored from the back/forward cache). Product cards, the
     grid markup, filters and lightboxes are deliberately untouched. */
  var teardown = function () {
    if (observer) {
      observer.disconnect();
      observer = null;
    }

    if (unsubscribe) {
      try { unsubscribe(); } catch (error) {}
      unsubscribe = null;
    }

    if (grid) {
      grid.removeEventListener("click", onGridClick);

      Array.prototype.forEach.call(grid.querySelectorAll("[data-lurei-inline]"), function (node) {
        if (node.parentNode) node.parentNode.removeChild(node);
      });

      Array.prototype.forEach.call(grid.querySelectorAll("[data-lurei-angle]"), function (node) {
        if (node.parentNode) node.parentNode.removeChild(node);
      });

      Array.prototype.forEach.call(grid.querySelectorAll("[data-lurei-tools]"), function (node) {
        if (node.parentNode) node.parentNode.removeChild(node);
      });

      Array.prototype.forEach.call(grid.querySelectorAll(".lurei-is-editing"), function (card) {
        card.classList.remove("lurei-is-editing");
      });
    }

    if (barEl && barEl.parentNode) barEl.parentNode.removeChild(barEl);
    barEl = null;

    if (fabEl && fabEl.parentNode) fabEl.parentNode.removeChild(fabEl);
    fabEl = null;

    if (modal && modal.parentNode) modal.parentNode.removeChild(modal);
    modal = null;

    if (toast && toast.parentNode) toast.parentNode.removeChild(toast);
    toast = null;
    clearTimeout(toastTimer);
    toastTimer = null;

    document.body.classList.remove("lurei-edit-mode");
    document.body.classList.remove("lurei-modal-open");

    editingId = null;
    angleId = null;
    pendingImages = [];
    lastFocus = null;
    mounted = false;
  };

  /* ---------------- Mount ---------------- */

  /* The admin dashboard links to collections.html?editMode=true, so the
     query string is honoured as well as the stored session flag. The flag is
     then written back so a refresh (and the EXIT & SAVE button) agree. */
  var requestedViaUrl = function () {
    /* The direct string check is the contract the dashboard hands off with.
       It runs first because an embedded/in-app browser can hand back a search
       string URLSearchParams does not parse the way we expect, and an owner
       must never be dropped into a storefront without their controls. */
    if (String(window.location.search || "").includes("editMode=true")) return true;

    try {
      return new URLSearchParams(window.location.search).get("editMode") === "true";
    } catch (error) {
      return false;
    }
  };

  /* Both parameters are part of the edit hand-off contract. If an older link
     or a manual visit arrives with only editMode=true, add the missing _ts
     cache-buster without reloading the page. */
  var ensureEditUrlCacheBuster = function () {
    if (!requestedViaUrl()) return;
    try {
      var url = new URL(window.location.href);
      if (url.searchParams.get("editMode") !== "true") return;
      if (url.searchParams.has("_ts")) return;
      url.searchParams.set("_ts", String(Date.now()));
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    } catch (error) {
      /* URL/history unavailable: the editor still mounts from the query check */
    }
  };

  /* The homepage is a pure storefront preview and never hosts the editor.
     It owns one of the GRID_IDS (products-container, the Top Selling
     carousel), so without this gate an admin who had the edit flag set would
     get the black edit bar, the ADD NEW PRODUCT fab and inline card tools
     overlaid on the live homepage.

     This is a page-identity check rather than CSS: skipping mount() means no
     bar element, no fab, no modal and no body.lurei-edit-mode class are ever
     created, so there is nothing to hide and no listener left attached.
     Editing happens on collections.html, launched from the dashboard. */
  var isStorefrontPreviewPage = function () {
    var path = String(window.location.pathname || "");
    return /(?:^|\/)index\.html?$/i.test(path);
  };

  /* The only page that hosts the editor. The sessionStorage fallback below is
     gated on this so a stray flag can never rewrite the homepage or any other
     storefront URL. */
  var isCollectionsPage = function () {
    var path = String(window.location.pathname || "");
    return /(?:^|\/)collections\.html?$/i.test(path) || /(?:^|\/)collections\/?$/i.test(path);
  };

  var restoringEditSession = false;

  /* A lost or stripped editMode query string must never kill the editor.
     The tab alone knows the session: the dashboard sets is_admin_editing_mode
     before navigating, and enterEditMode() keeps both flags fresh. When
     either flag says "an admin edit session is live on this tab", the query
     string is rewritten back onto the URL (history API - no reload flicker)
     and normal startup continues into mount(), which the rewritten URL then
     satisfies through requestedViaUrl(). The check ignores the referrer:
     browsers lose it on downloads, new tabs and some in-app webviews, which
     is exactly how this session used to be lost. */
  var restoreEditModeFromSession = function () {
    if (restoringEditSession) return true;
    if (requestedViaUrl()) return false;
    if (!isCollectionsPage()) return false;
    if (!catalogue.isEditSessionActive() && !catalogue.isEditIntentActive()) return false;

    var next;
    try {
      next = new URL(window.location.href);
    } catch (error) {
      return false;
    }

    next.searchParams.set("editMode", "true");
    next.searchParams.set("_ts", String(Date.now()));

    try {
      window.history.replaceState({}, "", next.pathname + next.search + next.hash);
    } catch (error) {
      /* History is best-effort: fall through and let the flags drive mount()
         directly rather than blocking the editor over a URL rewrite. */
    }
    return false;
  };

  var mount = function (options) {
    var force = !!(options && options.force);
    var rebuild = !!(options && options.rebuild);
    var isCleanlyMounted = function () {
      return !!(
        mounted &&
        observer &&
        barEl &&
        barEl.parentNode &&
        barEl.isConnected !== false &&
        grid &&
        grid.parentNode &&
        grid.isConnected !== false
      );
    };

    /* A forced mount aimed at a stale/broken/DOM-missing editor tears the old
       chrome down and rebuilds it fresh. When the editor is already cleanly
       mounted in this document, force is idempotent: repeated bootstrap calls
       (DOMContentLoaded + collections.html + dashboard hand-off) must not
       churn observers or rebuild the storefront mid-edit. bfcache restore
       passes { force:true, rebuild:true } to explicitly rebuild. */
    if (force) {
      if (isCleanlyMounted() && !rebuild) return true;
      teardown();
    } else if (mounted) {
      /* Guard against a second call: wiring twice would append a second bar,
         FAB and modal and leave two observers and two subscriptions running. */
      return true;
    }

    ensureEditUrlCacheBuster();
    var viaUrl = requestedViaUrl();

    /* Four equal routes count: the stored session flag (localStorage), the
       ?editMode=true query string, the dashboard's tab-scoped intent flag and
       the legacy tab-scoped edit-session flag. Whichever of the four survives
       the hand-off is enough to mount. */
    if (
      !catalogue.isEditModeRequested() &&
      !viaUrl &&
      !catalogue.isEditIntentActive() &&
      !catalogue.isEditSessionActive()
    ) {
      return false;
    }

    /* Storefront preview page: clear any stale flag and mount nothing, so
       the homepage stays byte-for-byte what a customer sees. Clearing the
       flag here also means ?editMode=true typed onto the homepage does not
       leak into the next page the admin opens. */
    if (isStorefrontPreviewPage()) {
      catalogue.exitEditMode();
      return false;
    }

    grid = findGrid();
    if (!grid) return false;

    /* canEdit() is the authority check on its own — shouldEdit() would also
       insist on the stored flag and so would reject a first visit that only
       has the query string. Once Supabase is configured a real admin session
       is required, which is what stops ?editMode=true in a visitor's own URL. */
    if (!catalogue.canEdit()) {
      catalogue.exitEditMode();
      leaveEditMode();
      return false;
    }

    catalogue.enterEditMode();

    wireEditMode();
    mounted = true;
    return true;
  };

  catalogue.mount = mount;

  /* Public names for the collections.html initializer. enableEditMode() and
     mountAdminControls({ force: true }) are the explicit "render the full
     editor now" entry points; both always rebuild from scratch. The
     parameter-free mountAdminControls() stays idempotent for compatibility. */
  catalogue.mountAdminControls = function (options) {
    return mount(options || {});
  };

  catalogue.enableEditMode = function () {
    return mount({ force: true });
  };

  /* Called by collections.html after load. Checking the query string here (as
     well as inside mount()) guarantees that ?editMode=true always triggers the
     complete edit-mode setup, regardless of any stored session flag. */
  catalogue.initEditModeFromUrl = function () {
    if (restoreEditModeFromSession()) return false;
    if (!requestedViaUrl()) return false;
    return mount({ force: true });
  };

  catalogue.restoreEditModeFromSession = restoreEditModeFromSession;
  catalogue.isCollectionsPage = isCollectionsPage;

  /* Exposed because the account/auth block further down the file runs in a
     separate closure and also needs to know it is on the storefront. */
  catalogue.isStorefrontPreviewPage = isStorefrontPreviewPage;

  /* The tag sits at the end of <body>, so the DOM is usually already parsed;
     both paths are handled to keep the script position-independent. The
     store half above is deliberately usable without a DOM. */
  if (typeof document === "undefined") return;

  var start = function (options) {
    /* A lost query string with a live admin session is repaired before any
       mount attempt, so the page re-enters edit mode with the expected URL. */
    if (restoreEditModeFromSession()) return false;

    try {
      return mount(options);
    } catch (error) {
      console.error("[Storefront Editor] could not start:", error && error.message);
      return false;
    }
  };

  /* The dashboard hand-off lands here on collections.html?editMode=true. That
     URL is an explicit instruction to render the editor, so it is checked
     directly (not only through the stored flag) and the full setup is forced
     on DOMContentLoaded. Forcing means stale chrome is removed and every
     control is rebuilt fresh, even if this page had already mounted once. */
  var startFromEditUrl = function (options) {
    /* The URL is the normal route; both session flags cover the reload,
       bfcache-restore and referrer-loss cases where the query string was
       stripped behind the browser's back. */
    if (
      !requestedViaUrl() &&
      !catalogue.isEditIntentActive() &&
      !catalogue.isEditSessionActive()
    ) {
      return false;
    }
    return start(options);
  };

  /* Back/forward cache: a restored page keeps the DOM and JS state from the
     earlier visit, so a storefront snapshot cached from a clean customer view
     can come back with the URL still reading ?editMode=true but no bar, FAB or
     card tools. A persisted restore therefore forces a complete rebuild; a
     normal initial pageshow is already covered by the DOMContentLoaded path. */
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("pageshow", function (event) {
      startFromEditUrl(event && event.persisted ? { force: true, rebuild: true } : undefined);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      startFromEditUrl({ force: true });
      start();
    });
  } else {
    startFromEditUrl({ force: true });
    start();
  }
})();


  /* SMS alert to the boutique — Brevo v3 SMS (same API key as email). No-op when
     no endpoint is configured. Silently resolves on failure (best-effort alert). */
  const sendSmsAlert = (content) => {
    try {
      const endpoint = CONFIG.SMS_WEBHOOK_URL.trim();
      if (!endpoint || !BREVO_CONFIG.apiKey) return Promise.resolve();
      return fetchWithTimeout(
        endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "api-key": BREVO_CONFIG.apiKey,
          },
          body: JSON.stringify({
            type: "transactional",
            unicodeEnabled: true,
            sender: "LUREI",
            recipient: `+${CONFIG.CONTACT_WHATSAPP}`,
            content,
            tag: "lurei-alert",
          }),
        },
        8000,
        "SMS alert service"
      )
        .then((response) => {
          if (!response.ok) {
            console.warn("[SMS] alert service responded with HTTP " + response.status);
          }
        })
        .catch((error) => {
          console.warn("[SMS] alert not delivered:", error && error.message ? error.message : error);
        });
    } catch {
      return Promise.resolve();
    }
  };



  /* ------------------------------------------------------------------ *
   * 3. Small, dependency-free helpers
   * ------------------------------------------------------------------ */
  const $ = (selector, scope = document) => scope.querySelector(selector);

  /* ------------------------------------------------------------------ *
   * Product image resolution - single allowlisted source
   *
   * Every storefront photo must resolve to one of the canonical files under
   * assets/products/ that belongs to a verified catalogue row. Unknown paths,
   * dead folders, remote URLs and data URLs are rejected up front instead of
   * probing extensions or retrying arbitrary locations.
   * ------------------------------------------------------------------ */
  const resolveCanonicalImage = (value) =>
    typeof canonicalVerifiedImage === "function"
      ? canonicalVerifiedImage(value)
      : "";

  const toNumber = (value) => {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const parsed = Number(String(value).replace(/[^0-9.-]/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  };

  /** Format a number into UAE Dirhams, e.g. 15 -> "AED 15.00". */
  const formatAED = (amount) => {
    const value = toNumber(amount);
    return `AED ${value.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  };

  /* ------------------------------------------------------------------ *
   * Currency switcher — AED (د.إ) ⇄ INR (₹)
   *   • Market rate: 1 AED = 26.08 INR (configurable in CONFIG)
   *   • Choice persists in localStorage; 'AED' is the store default.
   *   • All shopper-visible prices render through formatPrice().
   * ------------------------------------------------------------------ */
  const AED_TO_INR = toNumber(CONFIG.CURRENCY_RATE) > 0 ? toNumber(CONFIG.CURRENCY_RATE) : 26.08;
  const CURRENCY_STORAGE_KEY = "lurei_currency";

  const readSavedCurrency = () => {
    try {
      return localStorage.getItem(CURRENCY_STORAGE_KEY) === "INR" ? "INR" : "AED";
    } catch {
      return "AED";
    }
  };

  let activeCurrency = readSavedCurrency(); // "AED" | "INR"

  const saveCurrencyPreference = (code) => {
    try {
      localStorage.setItem(CURRENCY_STORAGE_KEY, code === "INR" ? "INR" : "AED");
    } catch {}
  };

  const currencyCode = () => activeCurrency; // "AED" | "INR"
  const currencySymbolLabel = () => (activeCurrency === "INR" ? "\u20B9 (INR)" : "AED (\u062F.\u0625)");

  /** AED amount → number to display in the active currency (INR: rounded paise-free). */
  const toDisplayNumber = (amountAED) => {
    const value = toNumber(amountAED) || 0;
    return activeCurrency === "INR" ? Math.round(value * AED_TO_INR) : value;
  };

  /** Single currency-aware price formatter used by every shopper-visible render. */
  const formatPrice = (amountAED) => {
    if (activeCurrency === "INR") {
      return `\u20B9 ${toDisplayNumber(amountAED).toLocaleString("en-IN")}`;
    }
    return formatAED(amountAED);
  };

  /** Exact storage-timestamp display: "12 Nov 2026, 4:35 PM". Returns ""
     when the product carries no stamp (legacy row never registered). */
  const formatDateAdded = (value) => {
    if (!value) return "";
    const parsed = typeof value === "number" ? new Date(value) : new Date(String(value));
    if (isNaN(parsed.getTime()) || parsed.getTime() < 946684800000) return "";
    const date = parsed.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
    const time = parsed.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
    return `${date}, ${time}`;
  };

  /** MutationObserver-less convenience: applies current currency to a card's price nodes. */
  const applyCurrencyToCard = (card) => {
    if (!card) return;
    card.querySelectorAll("[data-lurei-price]").forEach((el) => {
      const aed = Number(el.dataset.lureiPrice);
      el.textContent = activeCurrency === "INR"
        ? `\u20B9 ${Math.round(aed * AED_TO_INR).toLocaleString("en-IN")}`
        : formatAED(aed);
    });
  };

  /** Navbar currency toggle — syncs UI, persists choice, re-renders shopper prices. */
  const currencyToggleEls = Array.from(document.querySelectorAll(".currency-toggle"));

  const syncCurrencySelectors = () => {
    currencyToggleEls.forEach((select) => {
      select.value = activeCurrency === "INR" ? "INR" : "AED";
    });
  };

  const applyCurrencyAcross = () => {
    syncCurrencySelectors();
    renderPriceFilterOptions();
    renderTopSellers();
    refreshCollections();
    renderNewIn();
    renderCartItems();
  };

  const bindCurrencySwitcher = () => {
    currencyToggleEls.forEach((select) => {
      select.addEventListener("change", () => {
        const next = select.value === "INR" ? "INR" : "AED";
        if (next === activeCurrency) return;
        activeCurrency = next;
        saveCurrencyPreference(activeCurrency);
        applyCurrencyAcross();
      });
    });
  };

  /** Luxury toast — bottom-centre pill, auto-dismisses. */
  const showLureiToast = (message, type = "success") => {
    if (!document.body) return;
    let toast = document.querySelector(".lurei-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.className = "lurei-toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.body.appendChild(toast);
    }
    toast.classList.toggle("lurei-toast--error", type === "error");
    toast.textContent = message;
    requestAnimationFrame(() => toast.classList.add("is-visible"));
    clearTimeout(showLureiToast._timer);
    showLureiToast._timer = setTimeout(() => toast.classList.remove("is-visible"), 4200);
  };

  /** Two-letter initials of a title, for premium fallback placeholders. */
  const initialsOf = (title) =>
    String(title || "L")
      .split(/\s+/)
      .map((word) => word.charAt(0))
      .slice(0, 2)
      .join("")
      .toUpperCase();

  const CART_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 7h12l1.5 13h-15L6 7z"></path><path d="M9 10V6a3 3 0 0 1 6 0v4"></path></svg>';

  const WISHLIST_ICON =
    '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21l-8.5-8.5a5.6 5.6 0 1 1 8.5-7.5 5.6 5.6 0 1 1 8.5 7.5L12 21z"></path></svg>';

  /* Expand/maximize glyph for the product image lightbox trigger. Drawn with a
     brighter, heavier stroke so it stays legible on both dark and light photos. */
  const LIGHTBOX_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4H4v5"></path><path d="M15 4h5v5"></path><path d="M15 20h5v-5"></path><path d="M9 20H4v-5"></path></svg>';

  /** Stock count as a whole number of pieces, or null when nobody has counted.
 *  null is NOT zero: most of the built-in catalogue carries no count, and
 *  reading that as an empty shelf would stamp "OUT OF STOCK" over everything.
 *  The parse is deliberately strict - toNumber() strips letters, so it turns
 *  "n/a" into 0, which would quietly sell out a perfectly healthy piece. */
const stockOf = (value) => {
  let num = null;

  if (typeof value === "number") {
    num = Number.isFinite(value) ? value : null;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) num = Number(trimmed);
  }

  if (num === null) return null;
  const whole = Math.floor(num);
  return whole > 0 ? whole : 0;
};

/** Reads whichever field the data carries: the sheet export uses `stockCount`,
 *  the local store writes `stock`. `stockCount` wins when both are present. */
const rawStockOf = (product) => {
  if (!product) return null;
  return product.stockCount !== undefined && product.stockCount !== null
    ? product.stockCount
    : product.stock;
};

/** null means "no badge" — see stockOf() for why an absent count must never be
 *  read as an empty shelf. Only a positive count comes back. */
const stockCountOf = (product) => {
  const count = stockOf(rawStockOf(product));
  return count !== null && count > 0 ? count : null;
};

/** Sold out is now the admin's explicit flag and nothing else. A count of 0, or
 *  no count at all, means the shelf was never tallied for this piece - it hides
 *  the stock badge rather than claiming the piece cannot be bought. */
const isSoldOut = (product) => !!product && product.outOfStock === true;

/** Only ever called with a positive count; 0 and unset render no badge at all. */
const stockLabelFor = (count) => `STOCK ${count} LEFT`;

  /** Normalise unstructured sheet/wrapper rows into verified product objects.
   *  Anything that cannot be resolved to the 50-row allowlist is dropped before
   *  rendering, and no name-slug image probing or extension retries occur. */
  const normalizeProducts = (payload) => {
    const api = window.LureiCatalogue || {};
    let rows = [];
    if (Array.isArray(payload)) rows = payload;
    else if (
      payload &&
      typeof payload === "object" &&
      Array.isArray(payload.products)
    ) {
      rows = payload.products;
    }
    if (!rows.length) return [];

    const normalizeKey = (value) =>
      String(value || "")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");

    let activeRemoved = [];
    try {
      const rawStore =
        api.store && typeof api.store.raw === "function" ? api.store.raw() : null;
      if (rawStore && Array.isArray(rawStore.removed)) activeRemoved = rawStore.removed;
    } catch (error) {}
    const blockState =
      typeof api.makeBlockState === "function" ? api.makeBlockState(activeRemoved) : null;

    const INACTIVE_VALUES = {
      inactive: true, disabled: true, deactivated: true, archived: true,
      deleted: true, removed: true, hidden: true, draft: true, trash: true,
      trashed: true, unpublished: true, private: true, "0": true, no: true,
      false: true, off: true,
    };
    const STATUS_KEYS = [
      "status", "active", "enabled", "visible", "published", "state", "availability",
    ];
    const FLAG_KEYS = [
      "archived", "isarchived", "archivedat", "deleted", "isdeleted", "deletedat",
      "removed", "isremoved", "hidden", "ishidden", "draft", "isdraft",
      "trash", "trashed", "istrashed",
    ];
    const isInactiveRow = (row) => {
      const keys = Object.keys(row);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const norm = normalizeKey(key);
        const raw = row[key];
        if (STATUS_KEYS.indexOf(norm) !== -1) {
          if (raw === false || raw === 0) return true;
          if (typeof raw === "string") {
            const lower = raw.trim().toLowerCase();
            if (lower && INACTIVE_VALUES[lower]) return true;
          }
        }
        if (FLAG_KEYS.indexOf(norm) !== -1) {
          if (raw === true || raw === 1) return true;
          if (typeof raw === "string") {
            const lower = raw.trim().toLowerCase();
            if (
              lower &&
              (lower === "true" || lower === "yes" || lower === "1" || INACTIVE_VALUES[lower])
            ) {
              return true;
            }
          }
        }
      }
      return false;
    };

    const products = [];
    const seenIds = {};
    const seenTitles = {};

    rows.forEach((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return;
      if (isInactiveRow(row)) return;

      /* Accept legacy lowercase spellings, canonical Title Case headers and
         the flexible aliases supported by Code.gs (SKU, Name, Price AED,
         Image URL, etc.). Key lookup is case/punctuation-insensitive. */
      const map = Object.create(null);
      const keys = Object.keys(row);
      for (let i = 0; i < keys.length; i++) {
        const nk = normalizeKey(keys[i]);
        if (!nk) continue;
        const value = row[keys[i]];
        const current = map[nk];
        const currentBlank =
          current === null || current === undefined || current === "";
        if (currentBlank && value !== null && value !== undefined && value !== "") {
          map[nk] = value;
        } else if (!(nk in map)) {
          map[nk] = value;
        }
      }
      const get = (...names) => {
        for (let i = 0; i < names.length; i++) {
          const value = row[names[i]];
          if (value !== null && value !== undefined && value !== "") return value;
        }
        for (let i = 0; i < names.length; i++) {
          const value = map[normalizeKey(names[i])];
          if (value !== null && value !== undefined && value !== "") return value;
        }
        return null;
      };

      const rawTitle = get("title", "name", "Product Name", "ProductTitle", "Product Title");
      const title = rawTitle === null ? "" : String(rawTitle).trim();
      const rawPrimary = get(
        "image",
        "img",
        "image_url",
        "imageUrl",
        "Image URL",
        "photo",
        "picture",
        "Image",
        "mainImage",
        "thumbnail"
      );
      let primaryValue = rawPrimary;
      if (Array.isArray(rawPrimary)) {
        primaryValue =
          rawPrimary.find((entry) => typeof entry === "string" && entry.trim()) || "";
      }
      let image = typeof primaryValue === "string" ? primaryValue.trim() : "";

      const gallery = [];
      const addGallery = (value) => {
        if (Array.isArray(value)) {
          value.forEach(addGallery);
          return;
        }
        if (typeof value !== "string") return;
        value.split(/\s*\|\s*/).forEach((part) => {
          const entry = part.trim();
          if (entry && gallery.indexOf(entry) === -1) gallery.push(entry);
        });
      };
      addGallery(get("images", "Images", "gallery", "Gallery"));
      if (!image && gallery.length) image = gallery[0];
      if (image) {
        const existing = gallery.indexOf(image);
        if (existing !== -1) gallery.splice(existing, 1);
        gallery.unshift(image);
      }

      const rawStock = get(
        "stockCount",
        "stock",
        "Stock Count",
        "Stock",
        "quantity",
        "Quantity",
        "qty",
        "inventory"
      );
      const rawOutOfStock = get(
        "outOfStock",
        "Out Of Stock",
        "Out of Stock",
        "OutOfStock",
        "out_of_stock"
      );
      const normalized = {
        id: get("id", "ID", "product_id", "Product ID", "ProductID", "productId", "SKU", "sku", "product_sku", "Product SKU"),
        title: title,
        price: get("price", "Price", "Price (AED)", "Price AED", "priceAED", "AED", "amount", "Amount", "cost"),
        category: get("category", "Category", "filter", "Filter", "collection"),
        type: get("type", "Type", "kind", "productType"),
        image: image,
        images: gallery,
        description: get("description", "Description", "desc", "details"),
        badge: get("badge", "Badge", "tag", "Tag"),
        stock: rawStock === null ? null : rawStock,
        outOfStock:
          rawOutOfStock === true ||
          /^true$/i.test(String(rawOutOfStock || "").trim()),
        dateAdded: get(
          "dateAdded",
          "Added",
          "added",
          "Date Added",
          "date_added",
          "createdAt"
        ),
      };

      /* Purity checks run on the raw row before the allowlist sanitizer locks
         identity, so junk/test rows are rejected on their own merits. */
      const checkProduct = Object.assign({}, row, normalized, {
        title: normalized.title,
        description: normalized.description,
        image: image,
        images: gallery.slice(),
      });
      if (
        typeof api.dummyReasonFor === "function" &&
        api.dummyReasonFor(checkProduct)
      ) {
        return;
      }
      if (
        blockState &&
        typeof api.blockReasonForProduct === "function" &&
        api.blockReasonForProduct(checkProduct, blockState, {
          matchPurgeTitle: true,
          matchBinTitle: true,
        })
      ) {
        return;
      }
      if (
        typeof api.isDummyItem === "function" &&
        !api.dummyReasonFor &&
        api.isDummyItem(checkProduct)
      ) {
        return;
      }
      if (typeof api.sanitizeProduct !== "function") return;
      const product = api.sanitizeProduct(normalized);
      if (!product) return;

      const idKey = String(product.id);
      const titleKey = String(product.title || "").toLowerCase().replace(/\s+/g, " ");
      if (seenIds[idKey]) return;
      if (titleKey && seenTitles[titleKey]) return;
      seenIds[idKey] = true;
      if (titleKey) seenTitles[titleKey] = true;
      products.push(product);
    });

    return products;
  };

/* ------------------------------------------------------------------ *
   * 4. Product card rendering (Add to Cart)
   * ------------------------------------------------------------------ */
  const topGrid = $("#products-container");
  const collectionsGrid = $("#collections-container");
  const status = $("#trending-status");
  const loadMoreBtn = $("#load-more");

  const clearStatus = () => {
    if (status) {
      status.textContent = "";
      status.classList.remove("trending__status--error");
    }
  };

  /** Apex monogram shown when no verified photo can load. */
  const buildPlaceholder = (className, product) => {
    const placeholder = document.createElement("div");
    placeholder.className = className;
    placeholder.setAttribute("aria-hidden", "true");
    placeholder.textContent = initialsOf(product.title);
    return placeholder;
  };

  /* Shared image wiring:
   * canonical verified files resolve first, then admin-uploaded data URLs and
   * safe HTTPS image URLs (including Drive-hosted photos). Every gallery
   * source is tried in order, dead entries are remembered for the session,
   * and failed HTTPS photos get one cache-busted retry before the caller falls
   * back to its monogram. */
  const resolvedImages = new Map(); // src -> "" dead

  const sanitizeImageSource = (value) => {
    if (typeof value !== "string") return "";
    const canonical = resolveCanonicalImage(value);
    if (canonical) return canonical;
    const api = window.LureiCatalogue;
    if (api && typeof api.sanitizeImage === "function") {
      return api.sanitizeImage(value) || "";
    }
    return "";
  };

  const driveImageFallbacks = (value) => {
    if (typeof value !== "string") return [];
    const src = value.trim();
    if (!src) return [];
    const out = [];
    const push = (candidate) => {
      if (candidate && out.indexOf(candidate) === -1) out.push(candidate);
    };
    const idMatch =
      src.match(/[?&]id=([a-zA-Z0-9_-]+)/) ||
      src.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
      src.match(/lh3\.googleusercontent\.com\/d\/([a-zA-Z0-9_-]+)/);
    const driveId = idMatch ? idMatch[1] : "";
    if (driveId) {
      push("https://drive.google.com/thumbnail?id=" + driveId + "&sz=w1600");
      push("https://lh3.googleusercontent.com/d/" + driveId + "=w1600");
      push("https://drive.google.com/uc?export=view&id=" + driveId);
    }
    push(src);
    return out;
  };

  /* Primary cover for a product: canonical product.image when valid,
     otherwise its first verified gallery image. */
  const primaryImageOf = (product) => {
    if (!product) return "";
    const fromCover = sanitizeImageSource(product.image);
    if (fromCover) return fromCover;
    if (Array.isArray(product.images)) {
      for (let i = 0; i < product.images.length; i++) {
        const candidate = sanitizeImageSource(product.images[i]);
        if (candidate) return candidate;
      }
    }
    return "";
  };

  const wireImage = (img, product, onExhausted) => {
    if (!img) return;
    if (typeof img.__lureiWireCleanup === "function") {
      img.__lureiWireCleanup();
    }
    const sources = [];
    const addSource = (value) => {
      const raw = typeof value === "string" ? value.trim() : "";
      if (!raw) return;
      const candidates = /^https?:\/\//i.test(raw) ? driveImageFallbacks(raw) : [raw];
      candidates.forEach((candidate) => {
        const src = sanitizeImageSource(candidate);
        if (src && sources.indexOf(src) === -1) sources.push(src);
      });
    };
    if (product) {
      addSource(product.image);
      if (Array.isArray(product.images)) product.images.forEach(addSource);
      if (Array.isArray(product.gallery)) product.gallery.forEach(addSource);
      if (Array.isArray(product.fallbackImages)) product.fallbackImages.forEach(addSource);
      addSource(product.fallbackImage);
    }

    const liveSources = sources.filter((src) => resolvedImages.get(src) !== "");
    let stopped = false;
    let currentAttemptCleanup = null;

    const cleanup = () => {
      stopped = true;
      if (currentAttemptCleanup) {
        try {
          currentAttemptCleanup();
        } catch {}
        currentAttemptCleanup = null;
      }
      if (img.__lureiWireCleanup === cleanup) img.__lureiWireCleanup = null;
    };
    img.__lureiWireCleanup = cleanup;

    const finishExhausted = () => {
      if (stopped) return;
      const callback = onExhausted;
      cleanup();
      try {
        img.removeAttribute("src");
      } catch {}
      if (typeof callback === "function") callback();
    };

    if (!liveSources.length) {
      finishExhausted();
      return;
    }

    const tryUrl = (src, onFailure) => {
      if (stopped) return;
      if (currentAttemptCleanup) {
        try {
          currentAttemptCleanup();
        } catch {}
        currentAttemptCleanup = null;
      }
      let settled = false;
      const onLoaded = () => {
        if (settled) return;
        settled = true;
        if (currentAttemptCleanup) {
          try {
            currentAttemptCleanup();
          } catch {}
          currentAttemptCleanup = null;
        }
      };
      const onFailed = () => {
        if (settled) return;
        settled = true;
        if (currentAttemptCleanup) {
          try {
            currentAttemptCleanup();
          } catch {}
          currentAttemptCleanup = null;
        }
        if (!stopped) onFailure();
      };
      const cleanupAttempt = () => {
        img.removeEventListener("load", onLoaded);
        img.removeEventListener("error", onFailed);
      };
      currentAttemptCleanup = cleanupAttempt;
      img.addEventListener("load", onLoaded, { once: true });
      img.addEventListener("error", onFailed, { once: true });
      try {
        if (/^https?:\/\//i.test(src)) img.referrerPolicy = "no-referrer";
      } catch (refErr) {}
      img.src = src;
    };

    const trySourceAt = (index) => {
      if (stopped) return;
      if (index >= liveSources.length) {
        finishExhausted();
        return;
      }
      const baseSrc = liveSources[index];
      if (resolvedImages.get(baseSrc) === "") {
        trySourceAt(index + 1);
        return;
      }
      const isRetryableHttps = /^https:\/\//i.test(baseSrc);
      const retrySeparator = baseSrc.indexOf("?") === -1 ? "?" : "&";
      const retrySrc = baseSrc + retrySeparator + "_lurei_retry=" + Date.now();
      tryUrl(baseSrc, () => {
        if (stopped) return;
        if (isRetryableHttps) {
          tryUrl(retrySrc, () => {
            if (stopped) return;
            resolvedImages.set(baseSrc, "");
            trySourceAt(index + 1);
          });
        } else {
          resolvedImages.set(baseSrc, "");
          trySourceAt(index + 1);
        }
      });
    };

    trySourceAt(0);
  };

  const buildCard = (product, index) => {
    const card = document.createElement("article");
    card.className = "product-card";
    card.dataset.productId = String(product.id);
    card.style.animationDelay = `${Math.min(index % CONFIG.PAGE_SIZE, 3) * 80}ms`;

    const soldOut = isSoldOut(product);
    if (soldOut) card.classList.add("lurei-is-sold-out");

    const media = document.createElement("div");
    media.className = "product-card__media";

    /* One path for every card: wireImage() slugifies the name when there is no
       stored image, and the onerror net catches anything that still 404s.
       Grid cards ALWAYS render only the primary cover (images[0]/image) — no
       hover flip, no auto carousel; the multi-angle gallery lives solely in
       Quick View and the lightbox modal. */
    const img = document.createElement("img");
    img.alt = product.title;
    img.width = 500;
    img.height = 500;
    img.loading = "lazy";
    wireImage(img, product, () =>
      img.replaceWith(buildPlaceholder("product-card__placeholder", product))
    );
    media.appendChild(img);

    const badge = product.badge ? String(product.badge).trim() : null;
    if (badge) {
      const label = document.createElement("span");
      label.className = "product-card__badge";
      label.textContent = badge;
      media.appendChild(label);
    }

    if (soldOut) {
      const label = document.createElement("span");
      label.className = "product-card__badge product-card__badge--sold-out";
      label.textContent = "Out of Stock";
      media.appendChild(label);
    } else {
      /* Scarcity rides on the pill alone - no second line of stock copy in the
         body, so the card cannot contradict itself after a restock. */
      const count = stockCountOf(product);
      if (count) {
        const label = document.createElement("span");
        label.className = "product-card__badge product-card__badge--stock";
        label.textContent = stockLabelFor(count);
        media.appendChild(label);
      }
    }

    const was = toNumber(product.originalPrice);
    const now = toNumber(product.price);
    if (was !== null && now !== null && was > now) {
      const percent = Math.round(((was - now) / was) * 100);
      if (percent > 0 && !badge) {
        const label = document.createElement("span");
        label.className = "product-card__badge";
        label.textContent = `-${percent}%`;
        media.appendChild(label);
      }
    }

    const heart = document.createElement("button");
    heart.type = "button";
    heart.className = "wishlist-heart";
    heart.dataset.wishlistAdd = String(product.id);
    heart.dataset.wishlistTitle = product.title;
    heart.setAttribute("aria-label", `Add ${product.title} to wishlist`);
    heart.innerHTML = WISHLIST_ICON;
    if (hasWishlist(product.id)) heart.classList.add("is-wishlisted");
    media.appendChild(heart);

    /* Expand trigger — a pure absolute overlay on the image frame, so it adds
       zero width/height to the media box and cannot shrink the photo. It is a
       plain button with no cart/wishlist data attributes, so the existing
       delegation never mistakes it for an add-to-cart or wishlist action. */
    const expand = document.createElement("button");
    expand.type = "button";
    expand.className = "product-card__expand";
    expand.title = "Expand image";
    expand.setAttribute("aria-label", `View ${product.title} image`);
    expand.innerHTML = LIGHTBOX_ICON;
    media.appendChild(expand);

    const body = document.createElement("div");
    body.className = "product-card__body";

    const title = document.createElement("h3");
    title.className = "product-card__title";
    title.textContent = product.title;

    body.appendChild(title);

    if (product.description && typeof product.description === "string") {
      const description = document.createElement("p");
      description.className = "product-card__desc";
      description.textContent = product.description;
      body.appendChild(description);
    }

    const price = document.createElement("p");
    price.className = "product-card__price";
    if (was !== null && now !== null && was > now) {
      const wasPrice = document.createElement("span");
      wasPrice.className = "product-card__was";
      wasPrice.textContent = formatPrice(was);
      price.appendChild(wasPrice);
      const nowPrice = document.createElement("span");
      nowPrice.textContent = formatPrice(now);
      price.appendChild(nowPrice);
    } else {
      price.textContent = formatPrice(product.price);
    }
    body.appendChild(price);

    const cta = document.createElement("button");
    cta.className = "product-card__cta";
    cta.type = "button";
    if (!soldOut) cta.dataset.add = String(product.id);
    cta.innerHTML = `${CART_ICON}<span>${soldOut ? "Out of Stock" : "Add to Cart"}</span>`;
    cta.setAttribute(
      "aria-label",
      soldOut
        ? `${product.title} is out of stock`
        : `Add ${product.title} to cart — ${formatPrice(product.price)}`
    );
    if (soldOut) cta.disabled = true;
    body.appendChild(cta);

    card.append(media, body);
    return card;
  };

  /* ------------------------------------------------------------------ *
   * 4a-ii. Product image lightbox
   *
   * A single overlay is created on first use and reused from then on. The
   * viewer never touches the product record: it simply reads the resolved
   * source straight off the card's <img>, so the backend, cart and wishlist
   * paths stay exactly as they were.
   * ------------------------------------------------------------------ */
  let lightboxEl = null;
  let lightboxReturnFocus = null;

  const ensureLightbox = () => {
    if (lightboxEl) return lightboxEl;

    const overlay = document.createElement("div");
    overlay.className = "lightbox";
    overlay.id = "product-lightbox";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Product image viewer");
    overlay.setAttribute("aria-hidden", "true");

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "lightbox__close";
    closeBtn.setAttribute("aria-label", "Close image viewer");
    closeBtn.innerHTML = "&times;";

    const stage = document.createElement("figure");
    stage.className = "lightbox__stage";

    const img = document.createElement("img");
    img.className = "lightbox__img";
    img.alt = "";
    img.decoding = "async";

    stage.appendChild(img);

    /* Multi-angle viewer: one row of gallery thumbnails under the stage. It
       stays hidden for single-photo products. */
    const thumbs = document.createElement("div");
    thumbs.className = "lightbox__thumbs";

    overlay.append(closeBtn, stage, thumbs);
    document.body.appendChild(overlay);

    overlay.addEventListener("click", (event) => {
      /* Tapping the backdrop or the letterboxed space around the photo closes
         the viewer; tapping the photo itself does not. */
      if (event.target === overlay || event.target === stage) closeLightbox();
    });
    closeBtn.addEventListener("click", closeLightbox);

    lightboxEl = overlay;
    return overlay;
  };

  /* Lightbox gallery state — rebuilt on every openLightbox() call. "Subject"
     is the product title, used as the alt label of the main photo regardless
     of which angle is on stage. */
  let lightboxGallery = [];
  let lightboxIndex = 0;
  let lightboxSubject = "";

  const lightboxShow = (src) => {
    if (!lightboxEl) return;
    const stageImg = lightboxEl.querySelector(".lightbox__img");
    if (!stageImg) return;
    const stage = stageImg.parentNode;
    const oldPlaceholder = stage ? stage.querySelector(".lightbox__placeholder") : null;
    if (oldPlaceholder) oldPlaceholder.remove();
    stageImg.style.display = "";
    stageImg.alt = lightboxSubject || "";
    /* Local filenames heal through the shared probe exactly like card media;
       uploaded/WebP data URLs and CDN links pass straight through. If every
       source is genuinely dead, show this piece's initials rather than a
       shared fallback photo. */
    wireImage(stageImg, { image: src, title: lightboxSubject }, () => {
      stageImg.style.display = "none";
      if (!stage) return;
      const placeholder = document.createElement("div");
      placeholder.className = "product-card__placeholder lightbox__placeholder";
      placeholder.setAttribute("aria-hidden", "true");
      placeholder.textContent = initialsOf(lightboxSubject);
      stage.appendChild(placeholder);
    });
  };

  const lightboxRenderThumbs = () => {
    if (!lightboxEl) return;
    const host = lightboxEl.querySelector(".lightbox__thumbs");
    if (!host) return;

    host.replaceChildren();
    /* Extra angles only — the active shot does not need its own thumb. */
    lightboxGallery.forEach((src, i) => {
      const thumb = document.createElement("button");
      thumb.type = "button";
      thumb.className = "lightbox__thumb" + (i === lightboxIndex ? " is-on" : "");
      thumb.title = "Angle " + (i + 1);
      thumb.setAttribute("aria-label", "View angle " + (i + 1));

      const thumbImg = document.createElement("img");
      thumbImg.alt = "";
      thumbImg.decoding = "async";
      thumbImg.width = 72;
      thumbImg.height = 72;
      wireImage(thumbImg, { image: src, title: lightboxSubject }, () => {});
      thumb.appendChild(thumbImg);

      thumb.addEventListener("click", (event) => {
        event.stopPropagation();
        lightboxIndex = i;
        lightboxShow(lightboxGallery[i]);
        host.querySelectorAll(".lightbox__thumb").forEach((node, j) => {
          node.classList.toggle("is-on", j === i);
        });
      });

      host.appendChild(thumb);
    });

    host.hidden = lightboxGallery.length < 2;
  };

  const openLightbox = (src, alt, gallery) => {
    if (!src) return;
    const overlay = ensureLightbox();

    lightboxGallery = Array.isArray(gallery) && gallery.length ? gallery.slice() : [src];
    lightboxIndex = Math.max(0, lightboxGallery.indexOf(src));
    lightboxSubject = alt || "";
    lightboxShow(lightboxGallery[lightboxIndex]);
    lightboxRenderThumbs();

    lightboxReturnFocus = document.activeElement;
    overlay.classList.add("is-open");
    overlay.setAttribute("aria-hidden", "false");
    document.body.classList.add("lightbox-open");
    const closeBtn = overlay.querySelector(".lightbox__close");
    if (closeBtn) closeBtn.focus();
  };

  function closeLightbox() {
    if (!lightboxEl || !lightboxEl.classList.contains("is-open")) return;
    lightboxEl.classList.remove("is-open");
    lightboxEl.setAttribute("aria-hidden", "true");
    document.body.classList.remove("lightbox-open");
    if (
      lightboxReturnFocus &&
      typeof lightboxReturnFocus.focus === "function" &&
      document.contains(lightboxReturnFocus)
    ) {
      lightboxReturnFocus.focus();
    }
    lightboxReturnFocus = null;
  }

  /* Delegated open for the full-screen viewer. Three triggers share it:
      · the product card's expand badge,
      · the Quick View modal's expand badge,
      · the Quick View modal's main photo (tapping it whole).
      Only the Quick View triggers hand the full angle gallery to
      openLightbox(): multi-angle browsing lives solely inside the
      Product Detail / Quick-View modal, so a card-triggered viewer shows
      the primary cover alone — identical to the grid card itself. */
  document.addEventListener("click", (event) => {
    const cardExpand = event.target.closest(".product-card__expand");
    const quickExpand = event.target.closest(".quickview__expand");
    const quickImg = event.target.closest(".quickview__img");
    if (!cardExpand && !quickExpand && !quickImg) return;

    let img = null;
    let gallery = null;

    if (cardExpand) {
      /* Catalog grid cards stay single-image end to end: no gallery lookup
         here, so the lightbox opened from the grid can never become a
         multi-angle viewer. Quick View owns angle switching. */
      const media = cardExpand.closest(".product-card__media");
      img = media ? media.querySelector("img") : null;
    } else if (quickImg) {
      img = quickImg;
    } else {
      const stage = quickExpand.closest(".quickview__stage");
      img = stage ? stage.querySelector(".quickview__img") : null;
    }

    /* Quick View's current product carries the compiled-in gallery hint fields
       (fallbackImages etc.), so resolve through the same helper the thumbs use. */
    if (quickViewProduct && !cardExpand) gallery = quickViewGalleryFor(quickViewProduct);

    if (!img || !img.getAttribute("src")) return;

    event.preventDefault();
    openLightbox(img.currentSrc || img.src, img.alt || "", gallery);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    /* The viewer can sit on top of Quick View; ESC must dismiss only the
       top-most layer, so stop the event when the lightbox is the one open. */
    if (!lightboxEl || !lightboxEl.classList.contains("is-open")) return;
    event.stopImmediatePropagation();
    closeLightbox();
  });

  /* ------------------------------------------------------------------ *
   * 4b. New In — "Autumn Vault" curated arrivals
   * ------------------------------------------------------------------ */


  const newInGridEl = $("#new-in-grid");

  /* The curated six lead the rail, then whatever the admin has published since.
     Only genuine additions are appended: the catalogue holds every built-in
     product too, and a curated arrivals row that quietly grew to the whole
     shop would stop curating anything. */
  const catalogueAdditions = () => {
    const store = window.LureiCatalogue;
    if (!store || typeof store.created !== "function") return [];
    return store.created();
  };

  const newInProducts = () => {
    const additions = catalogueAdditions();
    if (additions.length) return additions;

    /* No admin-published arrivals yet: fall back to the newest catalogue
       pieces so the New In page is never blank while products exist. */
    const stampOf = (product) => {
      const raw = product && product.dateAdded;
      if (!raw) return 0;
      const parsed = typeof raw === "number" ? raw : Date.parse(String(raw));
      return isNaN(parsed) ? 0 : parsed;
    };
    const fallback = (Array.isArray(catalogue) ? catalogue : [])
      .map((product, index) => ({ product, index }))
      .sort((a, b) => stampOf(b.product) - stampOf(a.product) || a.index - b.index)
      .map((entry) => entry.product);
    return fallback.slice(0, 12);
  };

  const renderNewIn = () => {
    if (!newInGridEl) return;

    const fragment = document.createDocumentFragment();
    newInProducts().forEach((product, index) => {
      const soldOut = isSoldOut(product);

      const card = document.createElement("article");
      card.className = "new-in-card";
      card.dataset.productId = String(product.id);
      if (soldOut) card.classList.add("lurei-is-sold-out");
      card.style.animationDelay = `${index * 90}ms`;

      const media = document.createElement("div");
      media.className = "new-in-card__media";

      if (primaryImageOf(product)) {
        const img = document.createElement("img");
        img.alt = product.title;
        img.width = 500;
        img.height = 500;
        img.loading = "lazy";
        wireImage(img, product, () =>
          img.replaceWith(buildPlaceholder("new-in-card__placeholder", product))
        );
        media.appendChild(img);
      } else {
        media.appendChild(buildPlaceholder("new-in-card__placeholder", product));
      }

      const limited = document.createElement("span");
      limited.className = soldOut
        ? "new-in-card__limited new-in-card__limited--sold-out"
        : "new-in-card__limited";
      limited.textContent = soldOut ? "OUT OF STOCK" : "NEW ARRIVAL";

      const heart = document.createElement("button");
      heart.type = "button";
      heart.className = "wishlist-heart";
      heart.dataset.wishlistAdd = String(product.id);
      heart.dataset.wishlistTitle = product.title;
      heart.setAttribute("aria-label", `Add ${product.title} to wishlist`);
      heart.innerHTML = WISHLIST_ICON;
      if (hasWishlist(product.id)) heart.classList.add("is-wishlisted");

      if (!soldOut) media.append(limited);
      media.append(heart);

      const body = document.createElement("div");
      body.className = "new-in-card__body";

      const title = document.createElement("h3");
      title.className = "new-in-card__title";
      title.textContent = product.title;

      const desc = document.createElement("p");
      desc.className = "new-in-card__desc";
      desc.textContent = product.description || "A handcrafted piece.";

      const price = document.createElement("p");
      price.className = "new-in-card__price";
      price.textContent = formatPrice(product.price);

      const cta = document.createElement("button");
      cta.type = "button";
      cta.className = "product-card__cta";
      if (!soldOut) cta.dataset.add = String(product.id);
      cta.setAttribute(
        "aria-label",
        soldOut
          ? `${product.title} is out of stock`
          : `Add ${product.title} to cart — ${formatPrice(product.price)}`
      );
      cta.innerHTML = `${CART_ICON}<span>${soldOut ? "Out of Stock" : "Add to Cart"}</span>`;
      if (soldOut) cta.disabled = true;

      body.append(title);
      body.append(desc, price, cta);
      card.append(media, body);
      fragment.appendChild(card);
    });

    newInGridEl.replaceChildren(fragment);
  };



  /* ------------------------------------------------------------------ *
   * 5. Catalogue state + dual-section rendering
   * ------------------------------------------------------------------ */
  let catalogue = [];
  let topVisible = 0;

  /* Homepage "Top Selling" horizontal carousel: the 12 curated top sellers
   * (3 fixed batches of 4) lead the rotation, and every admin-added piece
   * joins the pool in its own batches right after them. The pool is rebuilt
   * on every rotation start, so a publish from the admin dashboard is in
   * the slider on the next render — no manual step, no UI change. */
  const TOP_SELLER_BATCHES = [
    [1, 5, 8, 11],
    [2, 4, 10, 16],
    [20, 27, 29, 32],
  ];
  const TOP_SELLER_IDS = TOP_SELLER_BATCHES.flat();
  const CAROUSEL_BATCH_SIZE = 4;
  const CAROUSEL_INTERVAL = 2000;

  const FILTERS = {
    all: () => catalogue,
    "under-150": () => catalogue.filter((p) => p.category === "under-150"),
    "under-100": () => catalogue.filter((p) => p.category === "under-100"),
    "under-50": () => catalogue.filter((p) => p.category === "under-50"),
    "under-30": () => catalogue.filter((p) => p.category === "under-30"),
    earrings: () => catalogue.filter((p) => p.type === "earrings" || p.type === "earring"),
    necklaces: () => catalogue.filter((p) => p.type === "necklace" || p.type === "necklaces"),
    rings: () => catalogue.filter((p) => p.type === "rings" || p.type === "ring"),
    bracelets: () => catalogue.filter((p) => p.type === "bracelets" || p.type === "bracelet" || p.type === "bangle" || p.type === "bangles"),
    watches: () => catalogue.filter((p) => p.type === "watch" || p.type === "watches"),
  };

  let activeFilter = "all";
  const filterTabs = document.querySelectorAll("[data-filter]");

  const renderInto = (container, products) => {
    if (!container) return;
    const fragment = document.createDocumentFragment();
    products.forEach((product, index) => {
      fragment.appendChild(buildCard(product, index));
    });
    container.replaceChildren(fragment);
  };

  let carouselTrack = null;
  let carouselIndex = 0;
  let carouselTimer = null;
  let carouselBatchCount = TOP_SELLER_BATCHES.length;

  /* The admin additions eligible for the slider, merged from BOTH sources —
     the active store catalogue's published pieces (store.created(), the same
     list the New In rail uses) and the lurei_new_admin_products registry
     (adminNewProducts()) — deduped by id first, then by lowercase title.
     Only pieces that are live in the CURRENT catalogue (id or title match)
     survive, so a recycle-binned or permanently deleted product can never
     slip back into the rotation. Newest publish first. */
  const carouselAdminAdditions = () => {
    const api = window.LureiCatalogue;
    const merged = [];
    const seenId = new Set();
    const seenTitle = new Set();
    const pushUnique = (product) => {
      if (!product || !product.title) return;
      const idKey = product.id === null || product.id === undefined ? "" : String(product.id);
      const titleKey = String(product.title).trim().toLowerCase();
      if (idKey && seenId.has(idKey)) return;
      if (titleKey && seenTitle.has(titleKey)) return;
      if (idKey) seenId.add(idKey);
      if (titleKey) seenTitle.add(titleKey);
      merged.push(product);
    };
    (catalogueAdditions() || []).forEach(pushUnique);
    if (api && typeof api.adminNewProducts === "function") {
      try {
        (api.adminNewProducts() || []).forEach(pushUnique);
      } catch (error) {
        /* Registry unreadable — the active-catalogue list above still holds. */
      }
    }

    const liveById = new Map(
      catalogue.map((p) => [p.id === null || p.id === undefined ? "" : String(p.id), p])
    );
    const liveByTitle = new Map(
      catalogue.map((p) => [String(p.title).trim().toLowerCase(), p])
    );
    return merged
      .map((row) => {
        const idKey = row.id === null || row.id === undefined ? "" : String(row.id);
        return (
          liveById.get(idKey) ||
          liveByTitle.get(String(row.title).trim().toLowerCase()) ||
          null
        );
      })
      .filter(Boolean);
  };

  /* The rotation pool: the curated top sellers in their original batch order,
     then every live admin addition. Chunked into CAROUSEL_BATCH_SIZE-sized
     pages; a final short page is padded by cycling from the pool's start, so
     every batch always renders the full 4-column grid and the slide
     geometry/timing never wobbles no matter how many pieces the owner adds. */
  const carouselBatches = () => {
    const byId = new Map(catalogue.map((p) => [Number(p.id), p]));
    const pool = [];
    TOP_SELLER_IDS.forEach((id) => {
      const product = byId.get(id);
      if (product) pool.push(product);
    });
    pool.push(...carouselAdminAdditions());

    const batches = [];
    for (let start = 0; start < pool.length; start += CAROUSEL_BATCH_SIZE) {
      const page = [];
      for (let i = 0; i < CAROUSEL_BATCH_SIZE; i++) {
        page.push(pool[(start + i) % pool.length]);
      }
      batches.push(page);
    }
    return batches;
  };

  /* One batch = one container width. With N batches the translate step is
     100/N % of the track — identical to the stock 3-batch CSS geometry
     (300% track / 33.333% batch) and correct for any batch count. */
  const carouselStep = () =>
    100 / (carouselBatchCount || TOP_SELLER_BATCHES.length);

  const carouselSlide = () => {
    if (!carouselTrack) return;
    /* Self-healing: if the timer was ever cleared, revive it so the loop
       can never freeze. */
    if (carouselTimer === null) {
      carouselTimer = window.setInterval(carouselSlide, CAROUSEL_INTERVAL);
    }
    carouselIndex++;
    if (carouselIndex > carouselBatchCount) {
      /* At the cloned first batch — snap back to the real one instantly. */
      carouselIndex = 0;
      carouselTrack.style.transition = "none";
      carouselTrack.style.transform = "translate3d(0, 0, 0)";
      void carouselTrack.offsetWidth; /* force reflow to commit the snap */
      carouselTrack.style.transition = "";
      return;
    }
    carouselTrack.style.transform = `translate3d(-${carouselIndex * carouselStep()}%, 0, 0)`;
  };

  const startTopRotation = () => {
    if (!topGrid) return;

    const batches = carouselBatches();
    const additions = carouselAdminAdditions();
    /* Don't spin up a skeleton carousel while the catalogue is still loading:
       wait for the curated dozen, or for at least one admin addition. */
    if (batches.length < TOP_SELLER_BATCHES.length && !additions.length) return;

    const track = document.createElement("div");
    track.className = "top-selling-track";
    /* Dynamic geometry: N batches plus the cloned seam page. The inline
       widths reproduce the stock CSS exactly at N=3 (300% / 33.333%) and
       scale automatically when admin additions extend the pool. */
    track.style.width = `${batches.length * 100}%`;
    batches.forEach((pageProducts) => {
      const page = document.createElement("div");
      page.className = "top-selling-batch";
      page.style.width = `${100 / batches.length}%`;
      pageProducts.forEach((product, i) => page.appendChild(buildCard(product, i)));
      track.appendChild(page);
    });
    /* Append a clone of the first batch so the loop is seamless. */
    track.appendChild(track.children[0].cloneNode(true));

    topGrid.replaceChildren(track);
    carouselTrack = track;
    carouselBatchCount = batches.length;
    carouselIndex = 0;

    /* The interval is created once and never paused, so auto-scroll always
       continues regardless of hover, focus, or tab activity. */
    if (carouselTimer !== null) window.clearInterval(carouselTimer);
    carouselTimer = window.setInterval(carouselSlide, CAROUSEL_INTERVAL);
  };

  const renderTopSellers = () => startTopRotation();

  const renderCollections = (list = catalogue) => {
    if (!collectionsGrid) return;
    const items = list && list.length ? list : [];
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "collections__empty";
      empty.textContent = "No products found";
      collectionsGrid.replaceChildren(empty);
      return;
    }
    renderInto(collectionsGrid, items);
  };

  /* Price buckets combined with the active category tab + live search.
     AED mode keeps clean 30/50 AED thresholds; INR mode matches converted
     item prices against clean 500/1,000 INR thresholds. */
  const PRICE_OPTIONS = {
    AED: [
      { value: "all", label: "All Prices" },
      { value: "under-30", label: "Under 30 AED" },
      { value: "30-50", label: "30 - 50 AED" },
      { value: "above-50", label: "Above 50 AED" },
    ],
    INR: [
      { value: "all", label: "All Prices" },
      { value: "under-30", label: "Under \u20B9500" },
      { value: "30-50", label: "\u20B9500 - \u20B91,000" },
      { value: "above-50", label: "Above \u20B91,000" },
    ],
  };

  const renderPriceFilterOptions = () => {
    const priceSelect = $("#price-filter");
    if (!priceSelect) return;
    const previous = priceSelect.value;
    const options = PRICE_OPTIONS[activeCurrency === "INR" ? "INR" : "AED"];
    priceSelect.innerHTML = options
      .map((o) => `<option value="${o.value}">${o.label}</option>`)
      .join("");
    priceSelect.value = options.some((o) => o.value === previous) ? previous : "all";
    priceRange = priceSelect.value;
  };

  const PRICE_RANGES = {
    all: () => (p) => true,
    "under-30": () => {
      const cap = activeCurrency === "INR" ? 500 : toDisplayNumber(30);
      return (p) => {
        const v = toDisplayNumber(p.price);
        return v > 0 && v <= cap;
      };
    },
    "30-50": () => {
      const lo = activeCurrency === "INR" ? 500 : toDisplayNumber(30);
      const hi = activeCurrency === "INR" ? 1000 : toDisplayNumber(50);
      return (p) => {
        const v = toDisplayNumber(p.price);
        return v > lo && v <= hi;
      };
    },
    "above-50": () => {
      const floor = activeCurrency === "INR" ? 1000 : toDisplayNumber(50);
      return (p) => toDisplayNumber(p.price) > floor;
    },
  };

  let searchQuery = "";
  let priceRange = "all";

  const refreshCollections = () => {
    const base = FILTERS[activeFilter]();
    const matchesPrice = PRICE_RANGES[priceRange]
      ? PRICE_RANGES[priceRange]()
      : PRICE_RANGES.all();
    const query = searchQuery.trim().toLowerCase();
    const items = base.filter((p) => {
      if (!matchesPrice(p)) return false;
      if (query && !String(p.title || "").toLowerCase().includes(query)) return false;
      return true;
    });
    renderCollections(items);
  };

  const applyFilter = (key) => {
    activeFilter = FILTERS[key] ? key : "all";
    filterTabs.forEach((tab) => {
      const isActive = tab.dataset.filter === activeFilter;
      tab.classList.toggle("is-active", isActive);
      tab.setAttribute("aria-selected", String(isActive));
    });
    refreshCollections();
  };

  const bindFilters = () => {
    filterTabs.forEach((tab) => {
      tab.addEventListener("click", () => applyFilter(tab.dataset.filter));
    });
  };

  /* Custom-category tabs from explicit creations only (registry via the
     catalogue API — product data is never scanned, so type variants can never
     spawn duplicates). Appended beside WATCHES with luxury .filter-tab
     styling; static tabs, FILTERS entries and existing listeners are never
     rebuilt or rebound. A custom tab is visible only while its category holds
     at least one available product; otherwise it hides automatically. */

  /* Sellable test: the explicit out-of-stock flag always wins; an uncounted
     shelf (null) and the boutique's 0-means-ample convention read as
     available, otherwise stock > 0 is required. */
  const isProductAvailable = (p) => {
    if (!p) return false;
    if (p.outOfStock === true) return false;
    if (p.stock === null || p.stock === undefined) return true;
    const n = Number(p.stock);
    if (!Number.isFinite(n)) return true;
    return n !== 0 ? n > 0 : true;
  };

  /* Fresh catalogue read (never the possibly-stale render list), so stock
     toggles are reflected even when this runs ahead of the next seed. */
  const readLiveProducts = () => {
    try {
      const api = window.LureiCatalogue;
      if (api && api.store && typeof api.store.read === "function") return api.store.read();
    } catch {}
    return [];
  };

  const customCategoryHasStock = (key) => {
    const want = String(key || "").trim().toUpperCase();
    if (!want) return false;
    return readLiveProducts().some(
      (p) => String((p && p.type) || "").trim().toUpperCase() === want && isProductAvailable(p)
    );
  };

  /* Shows/hides every custom tab from live availability. Falls back to ALL
     COLLECTIONS when the active custom tab runs dry. Display toggling only —
     buttons (and their listeners) are preserved, so restocking re-shows the
     same node. */
  const syncCustomTabsVisibility = () => {
    const wrap = document.querySelector(".filter-tabs");
    if (!wrap) return;
    wrap.querySelectorAll('[data-filter][data-custom="true"]').forEach((btn) => {
      const visible = customCategoryHasStock(btn.dataset.filter);
      btn.style.display = visible ? "" : "none";
      if (!visible && activeFilter === btn.dataset.filter) {
        applyFilter("all");
      }
    });
  };

  const ensureCustomFilter = (key) => {
    if (!FILTERS[key]) {
      const want = key;
      FILTERS[key] = () => catalogue.filter((p) => String((p && p.type) || "").trim().toUpperCase() === want);
    }
  };

  const appendCustomTab = (key) => {
    const wrap = document.querySelector(".filter-tabs");
    if (!wrap || !key) return;
    let exists = false;
    wrap.querySelectorAll("[data-filter]").forEach((tab) => {
      if (tab.dataset.filter === key) exists = true;
    });
    ensureCustomFilter(key);
    if (!exists) {
      const btn = document.createElement("button");
      btn.className = "filter-tab cat-btn";
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(activeFilter === key));
      if (activeFilter === key) btn.classList.add("is-active");
      btn.dataset.filter = key;
      btn.dataset.custom = "true";
      /* Name text only — no manual delete affordance; visibility is
         stock-driven (see syncCustomTabsVisibility). */
      btn.textContent = key;
      /* Listener lives only on the appended button; no existing tab or
         handler is touched. applyFilter() itself is unmodified. */
      btn.addEventListener("click", () => {
        applyFilter(key);
        wrap.querySelectorAll('[data-filter][data-custom="true"].is-active').forEach((b) => {
          b.classList.remove("is-active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("is-active");
        btn.setAttribute("aria-selected", "true");
      });
      wrap.appendChild(btn);
    }
    syncCustomTabsVisibility();
  };

  const renderCreatedTabs = () => {
    const wrap = document.querySelector(".filter-tabs");
    if (!wrap) return;
    if (!wrap.dataset.lureiCustomTabsBound) {
      wrap.dataset.lureiCustomTabsBound = "true";
      wrap.addEventListener("click", (event) => {
        const tab = event.target.closest("[data-filter]");
        if (!tab || tab.dataset.custom === "true") return;
        wrap.querySelectorAll('[data-filter][data-custom="true"].is-active').forEach((b) => {
          b.classList.remove("is-active");
          b.setAttribute("aria-selected", "false");
        });
      });
    }
    try {
      const api = window.LureiCatalogue;
      const created =
        api && typeof api.createdCategories === "function" ? api.createdCategories() : [];
      created.forEach((key) => appendCustomTab(key));
    } catch {}
    syncCustomTabsVisibility();
  };

  window.addEventListener("lurei:category-created", (event) => {
    const key = event && event.detail && event.detail.key;
    if (key) appendCustomTab(key);
  });

  /* Stock-change triggers (additive only — baseline store/catalogue code is
     untouched): every catalogue commit (publish, stock toggle/count update,
     out-of-stock switch, delete) re-syncs tab visibility from live data.
     Cross-tab storage writes for products or the created registry re-render
     first, then re-sync. Neither path writes anything back, so no loops. */
  if (!window.__lureiCustomStockSync) {
    window.__lureiCustomStockSync = true;
    try {
      const catalogueApi = window.LureiCatalogue;
      if (
        catalogueApi &&
        catalogueApi.store &&
        typeof catalogueApi.store.subscribe === "function"
      ) {
        catalogueApi.store.subscribe(() => syncCustomTabsVisibility());
      }
    } catch {}
    window.addEventListener("storage", (event) => {
      if (!event) return;
      /* The chunked catalogue (meta + chunks), its legacy single key, or the
         created registry; a null key means storage was cleared wholesale. */
      var api = window.LureiCatalogue;
      var masterKey =
        api && typeof api.isMasterStorageKey === "function"
          ? api.isMasterStorageKey(event.key)
          : event.key === null || event.key === "lurei_products";

      if (!masterKey && event.key !== "lurei_created_categories") {
        return;
      }
      renderCreatedTabs();
      syncCustomTabsVisibility();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderCreatedTabs);
  } else {
    renderCreatedTabs();
  }

  const bindCollectionTools = () => {
    const searchInput = $("#product-search");
    const priceSelect = $("#price-filter");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        searchQuery = searchInput.value;
        refreshCollections();
      });
    }
    if (priceSelect) {
      priceSelect.addEventListener("change", () => {
        priceRange = priceSelect.value;
        refreshCollections();
      });
    }
  };

  const updateLoadMore = () => {
    if (!loadMoreBtn) return;
    const hasMore = topVisible < catalogue.length;
    loadMoreBtn.hidden = !hasMore;
  };

  const bindLoadMore = () => {
    if (!loadMoreBtn) return;
    loadMoreBtn.addEventListener("click", () => {
      if (topVisible >= catalogue.length) return;
      topVisible = Math.min(catalogue.length, topVisible + CONFIG.PAGE_SIZE);
      renderTopSellers();
      updateLoadMore();
    });
  };

  const cleanCatalogueRow = (row) => {
    const api = window.LureiCatalogue;
    if (!api || !row || typeof row !== "object" || Array.isArray(row)) return null;
    if (typeof api.dummyReasonFor === "function" && api.dummyReasonFor(row)) return null;
    if (typeof api.sanitizeProduct !== "function") return null;
    const clean = api.sanitizeProduct(row);
    if (!clean) return null;
    if (
      typeof api.isAddressableProductId === "function" &&
      !api.isAddressableProductId(clean.id)
    ) {
      return null;
    }
    return clean;
  };

  const isJunkCatalogueRow = (row) => !cleanCatalogueRow(row);

  const seedCatalogue = (input) => {
    const rows = [];
    const seen = {};
    (Array.isArray(input) ? input : []).forEach((row) => {
      if (!row || isJunkCatalogueRow(row)) return;
      const clean = cleanCatalogueRow(row);
      if (!clean) return;
      const key = String(clean.id);
      if (seen[key]) return;
      seen[key] = true;
      rows.push(clean);
    });
    catalogue = [...rows];
    topVisible = Math.min(CONFIG.PAGE_SIZE, catalogue.length);
    renderTopSellers();
    refreshCollections();
    renderNewIn();
    updateLoadMore();
    clearStatus();
  };

  /* ------------------------------------------------------------------ *
   * 6. Cart (state + drawer)
   * ------------------------------------------------------------------ */
  const CART_STORAGE_KEY = "lurei_cart";

  const normalizeShopperList = (rawList, includeQuantity = true) => {
    const api = window.LureiCatalogue;
    if (!api || typeof api.sanitizeShopperItem !== "function") return [];
    if (!Array.isArray(rawList)) return [];
    const out = [];
    rawList.forEach((item) => {
      const clean = api.sanitizeShopperItem(item);
      if (!clean) return;
      const existing = out.find((row) => String(row.id) === String(clean.id));
      if (existing) {
        if (includeQuantity) {
          existing.quantity += Math.max(1, Math.floor(Number(clean.quantity) || 1));
        }
        return;
      }
      const row = {
        id: clean.id,
        title: clean.title,
        price: clean.price,
        image: clean.image,
      };
      if (includeQuantity) {
        row.quantity = Math.max(1, Math.floor(Number(clean.quantity) || 1));
      }
      out.push(row);
    });
    return out;
  };

  const readCart = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(CART_STORAGE_KEY) || "[]");
      return normalizeShopperList(parsed);
    } catch {
      return [];
    }
  };

  let cart = readCart(); // [{ id, title, price, image, quantity }]

  const saveCart = () => {
    cart = normalizeShopperList(cart);
    try {
      localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cart));
    } catch {}
  };

  const badge = $(".cart-badge");
  const drawer = $("#cart-drawer");
  const overlay = $("#cart-overlay");
  const cartItemsEl = $("#cart-items");
  const subtotalEl = $("#cart-subtotal");
  const checkoutBtn = $("#checkout-btn");

  const cartCount = () => cart.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const cartTotal = () => cart.reduce(
    (sum, item) => sum + (toNumber(item.price) || 0) * (Number(item.quantity) || 0),
    0
  );

  const updateBadge = () => {
    const count = cartCount();
    if (badge) {
      badge.textContent = String(count);
      badge.dataset.cartCount = String(count);
      badge.classList.remove("cart-badge--pulse");
      void badge.offsetWidth; // restart animation
      badge.classList.add("cart-badge--pulse");
    }
  };

  const renderCartItems = () => {
    if (!cartItemsEl || !subtotalEl || !checkoutBtn) return;
    subtotalEl.textContent = formatPrice(cartTotal());

    if (cart.length === 0) {
      checkoutBtn.disabled = true;
      drawer.classList.add("is-empty");
      cartItemsEl.replaceChildren(emptyState());
      return;
    }

    checkoutBtn.disabled = false;
    drawer.classList.remove("is-empty");

    const fragment = document.createDocumentFragment();
    cart.forEach((item) => {
      fragment.appendChild(buildCartItem(item));
    });
    cartItemsEl.replaceChildren(fragment);
  };

  const emptyState = () => {
    const wrap = document.createElement("div");
    wrap.className = "cart-empty";
    wrap.innerHTML =
      '<span class="cart-empty__icon" aria-hidden="true">&#10024;</span>' +
      '<p class="cart-empty__title">Your bag is empty</p>' +
      '<p class="cart-empty__text">Add a piece you love and it will appear here.</p>';
    return wrap;
  };

  const buildCartItem = (product) => {
    const item = document.createElement("div");
    item.className = "cart-item";
    item.dataset.id = product.id;

    const media = document.createElement("div");
    media.className = "cart-item__media";

    if (primaryImageOf(product)) {
      const img = document.createElement("img");
      img.alt = product.title;
      img.width = 72;
      img.height = 72;
      img.loading = "lazy";
      wireImage(img, product, () =>
        img.replaceWith(buildPlaceholder("cart-item__placeholder", product))
      );
      media.appendChild(img);
    } else {
      media.appendChild(buildPlaceholder("cart-item__placeholder", product));
    }

    const info = document.createElement("div");
    info.className = "cart-item__info";

    const title = document.createElement("p");
    title.className = "cart-item__title";
    title.textContent = product.title;

    const price = document.createElement("p");
    price.className = "cart-item__price";
    price.textContent = `${formatPrice(product.price)} each`;

    info.append(title, price);

    const controls = document.createElement("div");
    controls.className = "cart-item__controls";

    const qtyRow = document.createElement("div");
    qtyRow.className = "cart-item__qty";

    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "qty-btn qty-btn--minus";
    minus.dataset.action = "minus";
    minus.setAttribute("aria-label", `Decrease quantity of ${product.title}`);
    minus.textContent = "\u2212";

    const count = document.createElement("span");
    count.className = "cart-item__count";
    count.textContent = String(product.quantity);

    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "qty-btn qty-btn--plus";
    plus.dataset.action = "plus";
    plus.setAttribute("aria-label", `Increase quantity of ${product.title}`);
    plus.textContent = "+";

    qtyRow.append(minus, count, plus);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "cart-item__remove";
    remove.dataset.action = "remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${product.title} from cart`);

    controls.append(qtyRow, remove);
    item.append(media, info, controls);
    return item;
  };

  const findVerifiedCartProduct = (id) => {
    const api = window.LureiCatalogue;
    const product = catalogue.find((p) => String(p.id) === String(id));
    if (!product || !api || typeof api.sanitizeProduct !== "function") return null;
    return api.sanitizeProduct(product);
  };

  const addToCart = (id) => {
    const product = findVerifiedCartProduct(id);
    if (!product) return;

    const existing = cart.find((item) => String(item.id) === String(product.id));
    if (existing) {
      existing.quantity += 1;
    } else {
      cart.push({
        id: product.id,
        title: product.title,
        price: product.price,
        image: product.image,
        quantity: 1,
      });
    }

    saveCart();
    updateBadge();
    renderCartItems();
    showLureiToast(`Added to bag \u2014 ${product.title}`);
  };

  /* Quick View adds N pieces at once. Same storage contract as addToCart() —
     it reuses the shared cart array, saveCart(), updateBadge() and
     renderCartItems() and never rewrites the cart mechanics themselves. */
  const addToCartQuantity = (id, qty) => {
    const product = findVerifiedCartProduct(id);
    if (!product) return;
    const amount = Math.max(1, Math.floor(Number(qty) || 1));

    const existing = cart.find((item) => String(item.id) === String(product.id));
    if (existing) {
      existing.quantity += amount;
    } else {
      cart.push({
        id: product.id,
        title: product.title,
        price: product.price,
        image: product.image,
        quantity: amount,
      });
    }

    saveCart();
    updateBadge();
    renderCartItems();
    showLureiToast(`Added to bag \u2014 ${product.title}`);
  };

  const changeQty = (id, action) => {
    const item = cart.find((p) => String(p.id) === String(id));
    if (!item) return;

    if (action === "plus") item.quantity += 1;
    if (action === "minus") item.quantity = Math.max(1, item.quantity - 1);
    if (action === "remove") {
      cart = cart.filter((p) => String(p.id) !== String(id));
    }

    saveCart();
    updateBadge();
    renderCartItems();
  };

  const openDrawer = () => {
    renderCartItems();
    drawer.classList.add("is-open");
    overlay.classList.add("is-open");
    document.body.classList.add("lock-scroll");
  };

  const closeDrawer = () => {
    drawer.classList.remove("is-open");
    overlay.classList.remove("is-open");
    if (!modal.classList.contains("modal--open")) {
      document.body.classList.remove("lock-scroll");
    }
  };

  /* Delegated cart item controls — one listener on the parent container */
  if (cartItemsEl) {
    cartItemsEl.addEventListener("click", (event) => {
      const actionBtn = event.target.closest("[data-action]");
      if (!actionBtn) return;
      const itemEl = actionBtn.closest("[data-id]");
      if (!itemEl) return;
      changeQty(itemEl.dataset.id, actionBtn.dataset.action);
    });
  }

  /* Restore persisted cart on load */
  updateBadge();
  renderCartItems();

  /* ------------------------------------------------------------------ *
   * 6b. Product Quick View modal
   *
   * Opens from a product photo or title in the grid. Injected once on
   * first use and reused, mirroring the lightbox/service-modal pattern.
   * It reads product data and hands the chosen quantity to the shared
   * cart helpers — no edit-mode, stock-toggle or storage logic is touched.
   * ------------------------------------------------------------------ */
  const QUICKVIEW_CLOSE_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>';

  let quickViewEl = null;
  let quickViewProduct = null;
  let quickViewQty = 1;
  let quickViewReturnFocus = null;

  /* Gallery sources: prefer an explicit photo array, otherwise fall back to the
     single product image (and its stored fallback), de-duplicated. */
  const quickViewGalleryFor = (product) => {
    const out = [];
    const add = (value) => {
      if (typeof value !== "string") return;
      const src = sanitizeImageSource(value);
      if (src && out.indexOf(src) === -1) out.push(src);
    };
    if (Array.isArray(product.images)) product.images.forEach(add);
    if (Array.isArray(product.gallery)) product.gallery.forEach(add);
    add(product.image);
    if (Array.isArray(product.fallbackImages)) product.fallbackImages.forEach(add);
    add(product.fallbackImage);
    return out;
  };

  /* Resolve a photo through the shared probe so local filenames heal exactly
     like they do on the cards; never replaces the node, just marks failure. */
  const resolveQuickViewImage = (img, src, product) => {
    img.classList.remove("is-missing");
    wireImage(img, { image: src, title: product.title }, () => {
      img.classList.add("is-missing");
    });
  };

  const ensureQuickView = () => {
    if (quickViewEl) return quickViewEl;

    const overlay = document.createElement("div");
    overlay.className = "quickview-overlay";
    overlay.id = "quickview-overlay";
    overlay.setAttribute("aria-hidden", "true");

    const modal = document.createElement("div");
    modal.className = "quickview";
    modal.id = "quickview-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "quickview-title");
    modal.hidden = true;

    const card = document.createElement("div");
    card.className = "quickview__card";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "quickview__close";
    closeBtn.setAttribute("aria-label", "Close quick view");
    closeBtn.innerHTML = QUICKVIEW_CLOSE_ICON;

    /* Media column */
    const media = document.createElement("div");
    media.className = "quickview__media";

    const stage = document.createElement("div");
    stage.className = "quickview__stage";
    const mainImg = document.createElement("img");
    mainImg.className = "quickview__img";
    mainImg.alt = "";
    mainImg.decoding = "async";

    const stageExpand = document.createElement("button");
    stageExpand.type = "button";
    stageExpand.className = "quickview__expand";
    stageExpand.title = "View full size";
    stageExpand.setAttribute("aria-label", "View image full size");
    stageExpand.innerHTML = LIGHTBOX_ICON;

    stage.append(mainImg, stageExpand);

    const thumbs = document.createElement("div");
    thumbs.className = "quickview__thumbs";
    media.append(stage, thumbs);

    /* Details column */
    const info = document.createElement("div");
    info.className = "quickview__info";

    const eyebrow = document.createElement("p");
    eyebrow.className = "quickview__eyebrow";
    eyebrow.textContent = "LUR\u00C9I COLLECTION";

    const title = document.createElement("h2");
    title.className = "quickview__title";
    title.id = "quickview-title";

    const price = document.createElement("p");
    price.className = "quickview__price";

    const desc = document.createElement("p");
    desc.className = "quickview__desc";

    const qtyWrap = document.createElement("div");
    qtyWrap.className = "quickview__qty-wrap";
    const qtyLabel = document.createElement("span");
    qtyLabel.className = "quickview__qty-label";
    qtyLabel.textContent = "Quantity";
    const qty = document.createElement("div");
    qty.className = "quickview__qty";

    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "quickview__step";
    minus.dataset.step = "-1";
    minus.setAttribute("aria-label", "Decrease quantity");
    minus.textContent = "\u2212";

    const count = document.createElement("span");
    count.className = "quickview__count";
    count.setAttribute("aria-live", "polite");
    count.textContent = "1";

    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "quickview__step";
    plus.dataset.step = "1";
    plus.setAttribute("aria-label", "Increase quantity");
    plus.textContent = "+";

    qty.append(minus, count, plus);
    qtyWrap.append(qtyLabel, qty);

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "quickview__add";
    addBtn.textContent = "Add to Bag";

    /* A-to-Z detail ledger: ID, category, stock state and the exact storage
       timestamp of the record, straight from the stored object. */
    const meta = document.createElement("div");
    meta.className = "quickview__meta";

    info.append(eyebrow, title, price, desc, meta, qtyWrap, addBtn);
    card.append(closeBtn, media, info);
    modal.appendChild(card);
    document.body.append(overlay, modal);

    /* ---- Wiring ---- */
    closeBtn.addEventListener("click", closeQuickView);
    overlay.addEventListener("click", closeQuickView);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeQuickView();
    });

    qty.addEventListener("click", (event) => {
      const step = event.target.closest("[data-step]");
      if (!step) return;
      setQuickViewQty(quickViewQty + Number(step.dataset.step));
    });

    addBtn.addEventListener("click", () => {
      if (!quickViewProduct || isSoldOut(quickViewProduct)) return;
      const id = quickViewProduct.id;
      addToCartQuantity(id, quickViewQty);
      closeQuickView();
      openDrawer();
    });

    quickViewEl = { overlay, modal, stage, mainImg, thumbs, title, price, desc, meta, count, minus, plus, addBtn, closeBtn };
    return quickViewEl;
  };

  const quickViewCap = (product) => {
    if (isSoldOut(product)) return 0;
    const counted = stockCountOf(product);
    return counted && counted > 0 ? counted : Infinity;
  };

  const setQuickViewQty = (next) => {
    const cap = quickViewProduct ? quickViewCap(quickViewProduct) : Infinity;
    const upper = cap === Infinity ? Infinity : Math.max(1, cap);
    quickViewQty = Math.max(1, Math.min(Number(next) || 1, upper));
    if (quickViewEl) {
      quickViewEl.count.textContent = String(quickViewQty);
      quickViewEl.minus.disabled = quickViewQty <= 1;
      quickViewEl.plus.disabled = cap !== Infinity && quickViewQty >= upper;
    }
  };

  const buildQuickViewGallery = (ui, product) => {
    const sources = quickViewGalleryFor(product);
    ui.thumbs.replaceChildren();

    /* Swaps only the <img>, leaving the persistent expand badge in place. */
    const swapStageImage = (node) => {
      const current = ui.stage.querySelector(".quickview__img");
      if (current) current.replaceWith(node);
      else ui.stage.prepend(node);
      ui.mainImg = node;
    };

    if (!sources.length) {
      const missing = document.createElement("img");
      missing.className = "quickview__img is-missing";
      missing.alt = "";
      swapStageImage(missing);
      ui.thumbs.hidden = true;
      return;
    }

    /* Thumbnails only earn their space when there is more than one photo to
       switch between; a lone image renders clean with no empty strip. */
    ui.thumbs.hidden = sources.length <= 1;

    /* A fresh <img> per swap keeps wireImage() from stacking load/error
       probes on one node as the shopper flips between thumbnails. */
    const setMain = (index) => {
      const fresh = document.createElement("img");
      fresh.className = "quickview__img";
      fresh.alt = product.title;
      fresh.decoding = "async";
      resolveQuickViewImage(fresh, sources[index], product);
      swapStageImage(fresh);
      Array.prototype.forEach.call(ui.thumbs.children, (el, i) => {
        el.classList.toggle("is-active", i === index);
        el.setAttribute("aria-pressed", i === index ? "true" : "false");
      });
    };

    sources.forEach((src, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quickview__thumb";
      btn.setAttribute("aria-label", `Show image ${index + 1} of ${sources.length}`);
      const img = document.createElement("img");
      img.alt = "";
      img.decoding = "async";
      resolveQuickViewImage(img, src, product);
      btn.appendChild(img);
      btn.addEventListener("click", () => setMain(index));
      ui.thumbs.appendChild(btn);
    });

    setMain(0);
  };

  function openQuickView(product, trigger) {
    if (!product) return;
    const ui = ensureQuickView();

    quickViewProduct = product;
    quickViewReturnFocus = trigger || document.activeElement;

    ui.title.textContent = product.title;
    ui.desc.textContent =
      (product.description && String(product.description).trim()) ||
      "A LUR\u00C9I piece finished for quiet, everyday luxury.";

    const was = toNumber(product.originalPrice);
    const now = toNumber(product.price);
    ui.price.replaceChildren();
    if (was !== null && now !== null && was > now) {
      const wasEl = document.createElement("span");
      wasEl.className = "quickview__was";
      wasEl.textContent = formatPrice(was);
      const nowEl = document.createElement("span");
      nowEl.textContent = formatPrice(now);
      ui.price.append(wasEl, nowEl);
    } else {
      ui.price.textContent = formatPrice(product.price);
    }

    const soldOut = isSoldOut(product);
    ui.addBtn.disabled = soldOut;
    ui.addBtn.textContent = soldOut ? "Out of Stock" : "Add to Bag";

    /* A-to-Z record details, re-read on every open so restocks, price edits
       and timestamps always show the current stored truth. */
    if (ui.meta) {
      ui.meta.replaceChildren();
      const rows = [];

      const addedStamp = formatDateAdded(product.dateAdded);
      if (addedStamp) {
        rows.push(["In LURÉI since", addedStamp]);
      }
      if (product.id !== null && product.id !== undefined && String(product.id) !== "") {
        rows.push(["Record ID", `#${product.id}`]);
      }
      if (product.type) {
        const label =
          (product.type === "earrings" ? "Earrings" :
          product.type === "rings" ? "Rings" :
          product.type === "necklaces" ? "Necklaces" :
          product.type === "bracelets" ? "Bracelets" :
          product.type === "watches" ? "Watches" : product.type);
        rows.push(["Category", label]);
      }
      if (isSoldOut(product)) {
        rows.push(["Availability", "Out of stock"]);
      } else if (stockCountOf(product)) {
        rows.push(["Availability", `In stock · ${stockCountOf(product)} left`]);
      }
      if (product.badge) {
        rows.push(["Badge", String(product.badge)]);
      }

      rows.forEach(([key, value]) => {
        const row = document.createElement("div");
        row.className = "quickview__meta-row";
        const term = document.createElement("span");
        term.className = "quickview__meta-key";
        term.textContent = key;
        const detail = document.createElement("span");
        detail.className = "quickview__meta-value";
        detail.textContent = value;
        row.append(term, detail);
        ui.meta.appendChild(row);
      });
      ui.meta.hidden = rows.length === 0;
    }

    setQuickViewQty(1);
    buildQuickViewGallery(ui, product);

    ui.overlay.classList.add("is-open");
    ui.overlay.setAttribute("aria-hidden", "false");
    ui.modal.hidden = false;
    ui.modal.classList.add("quickview--open");
    document.body.classList.add("lock-scroll");
    window.requestAnimationFrame(() => ui.closeBtn.focus());
  }

  function closeQuickView() {
    const ui = quickViewEl;
    if (!ui || ui.modal.hidden) return;
    ui.modal.classList.remove("quickview--open");
    ui.modal.hidden = true;
    ui.overlay.classList.remove("is-open");
    ui.overlay.setAttribute("aria-hidden", "true");
    document.body.classList.remove("lock-scroll");

    if (
      quickViewReturnFocus &&
      typeof quickViewReturnFocus.focus === "function" &&
      document.contains(quickViewReturnFocus)
    ) {
      quickViewReturnFocus.focus();
    }
    quickViewReturnFocus = null;
    quickViewProduct = null;
  }

  /* The whole card is the tap target (photo, copy and the ivory padding alike).
     Skipped while the admin editor is active, and any tap that lands on a card
     control is handed back to that control: the Add to Cart and wishlist
     handlers stay untouched, and the expand badge stays owned by the lightbox. */
  document.addEventListener("click", (event) => {
    if (document.body.classList.contains("lurei-edit-mode")) return;

    const card = event.target.closest(".product-card");
    if (!card) return;

    if (
      event.target.closest(
        "button, a, .wishlist-heart, .product-card__cta, .lurei-card-tools, [data-lurei-action], [data-lurei-inline]"
      )
    ) {
      return;
    }

    const product = catalogue.find((p) => String(p.id) === String(card.dataset.productId));
    if (!product) return;

    event.preventDefault();
    openQuickView(product, card);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeQuickView();
  });

  /* ------------------------------------------------------------------ *
   * 7. Checkout modal
   * ------------------------------------------------------------------ */
  const modal = $("#checkout-modal");
  const modalOverlay = $("#checkout-overlay");
  const modalClose = $("#checkout-close");
  const checkoutClose = modalClose;
  const checkoutForm = $("#checkout-form");
  const checkoutSuccess = $("#checkout-success");
  const summaryLabel = $("#checkout-items-label");
  const summaryTotal = $("#checkout-summary-total");
  const submitTotal = $("#checkout-submit-total");
  const payOptions = document.querySelectorAll('input[name="payment"]');

  const openCheckout = () => {
    if (cart.length === 0) return;
    closeDrawer();

    const count = cartCount();
    summaryLabel.textContent = `Items (${count})`;
    summaryTotal.textContent = formatPrice(cartTotal());
    const submitCurrencyEl = $("#checkout-submit-currency");
    if (submitCurrencyEl) {
      submitCurrencyEl.textContent = activeCurrency === "INR" ? "\u20B9" : "AED";
    }
    submitTotal.textContent = activeCurrency === "INR"
      ? toDisplayNumber(cartTotal()).toLocaleString("en-IN")
      : cartTotal().toFixed(2);

    modal.hidden = false;
    modalOverlay.classList.add("is-open");
    modal.classList.add("modal--open");
    document.body.classList.add("lock-scroll");

    const firstField = $("#cust-name");
    if (firstField) setTimeout(() => firstField.focus(), 120);
  };

  const closeCheckout = () => {
    modal.hidden = true;
    modalOverlay.classList.remove("is-open");
    modal.classList.remove("modal--open");
    renderCartItems();
    document.body.classList.remove("lock-scroll");
  };

  const resetCheckoutView = () => {
    checkoutForm.hidden = false;
    checkoutSuccess.hidden = true;
    checkoutForm.reset();
    /* A fresh checkout session may place a new order; the double-submit
       guard below is per-session, not per-page-load. */
    checkoutForm.dataset.placingOrder = "";
    payOptions.forEach((radio) => {
      radio.closest(".pay-option").classList.toggle("is-selected", radio.checked);
    });
  };

  const buildOrderReference = () => `LUREI-${Date.now().toString().slice(-6)}`;

  /* The drawer, modal and overlay only exist on storefront pages. Pages that
     load this file without them (admin dashboard, admin login) must not have
     the whole script abort here, or nothing defined further down ever
     registers. */
  if (checkoutBtn) {
    checkoutBtn.addEventListener("click", openCheckout);
  }
  if (checkoutClose) {
    checkoutClose.addEventListener("click", () => {
      resetCheckoutView();
      closeCheckout();
    });
  }

  if (modalOverlay) {
    modalOverlay.addEventListener("click", () => {
      resetCheckoutView();
      closeCheckout();
    });
  }

  payOptions.forEach((radio) => {
    radio.addEventListener("change", () => {
      document.querySelectorAll(".pay-option").forEach((option) => {
        option.classList.remove("is-selected");
      });
      radio.closest(".pay-option").classList.add("is-selected");
    });
  });

  /* High-end jsPDF invoice — luxury black & gold Order Invoice */
  const generateLureiInvoice = ({ orderId, name, phone, email, address, paymentLabel, items, totalPrice }) => {
    if (!window.jspdf || !window.jspdf.jsPDF) {
      console.error("[Invoice] jsPDF library not loaded.");
      return;
    }
    try {
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ unit: "pt", format: "a4" });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const marginX = 48;
      const WHITE = [255, 255, 255];        // #FFFFFF — Crisp White
      const BLACK = [17, 17, 17];           // #111111 — Rich Black
      const CHARCOAL = [51, 51, 51];        // #333333 — body / customer details
      const GOLD = [212, 175, 55];          // #D4AF37 — Metallic Gold accents
      const GREY_ROW = [249, 249, 249];     // #F9F9F9 — alternating table rows
      const GRID = [229, 229, 229];         // #E5E5E5 — subtle table gridlines
      const FOOTER_GREY = [102, 102, 102];  // #666666 — footer message

      /* Crisp White canvas — pure, clean #FFFFFF background */
      doc.setFillColor(...WHITE);
      doc.rect(0, 0, pageW, pageH, "F");

      /* Deep rich black header band with a metallic gold 1pt underline */
      doc.setFillColor(...BLACK);
      doc.rect(0, 0, pageW, 96, "F");
      doc.setDrawColor(...GOLD);
      doc.setLineWidth(1);
      doc.line(0, 96, pageW, 96);

      doc.setTextColor(...WHITE);
      doc.setFont("times", "bold");
      doc.setFontSize(26);
      doc.text("LUREI DUBAI", marginX, 50);
      doc.setTextColor(...GOLD);
      doc.setFont("times", "normal");
      doc.setFontSize(9);
      doc.text("FINE JEWELLERY & ACCESSORIES", marginX, 68);
      doc.setTextColor(...WHITE);
      doc.setFont("times", "bold");
      doc.setFontSize(14);
      doc.text("OFFICIAL INVOICE", pageW - marginX, 52, { align: "right" });

      /* Order meta — rich black headings, charcoal body */
      let y = 138;
      doc.setFont("times", "bold");
      doc.setFontSize(11);
      doc.setTextColor(...BLACK);
      doc.text(`Order Reference: #${orderId}`, marginX, y);
      doc.setFont("times", "normal");
      doc.setFontSize(10);
      doc.setTextColor(...CHARCOAL);
      y += 18;
      doc.text(`Date: ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}`, marginX, y);
      doc.text(`Payment Method: ${paymentLabel}`, marginX + 300, y);

      /* Customer details — two-tone serif fields (black labels, charcoal values) */
      const drawInvoiceField = (labelText, value, x, yPos) => {
        doc.setFont("times", "bold");
        doc.setTextColor(...BLACK);
        doc.text(`${labelText}:`, x, yPos);
        const labelWidth = doc.getTextWidth(`${labelText}: `);
        doc.setFont("times", "normal");
        doc.setTextColor(...CHARCOAL);
        doc.text(value, x + labelWidth, yPos);
      };

      y += 34;
      doc.setFont("times", "bold");
      doc.setFontSize(12);
      doc.setTextColor(...BLACK);
      doc.text("CUSTOMER DETAILS", marginX, y);
      doc.setDrawColor(...GOLD);
      doc.setLineWidth(0.75);
      doc.line(marginX, y + 4, marginX + 64, y + 4);
      doc.setFontSize(10);

      y += 20;
      drawInvoiceField("Name", name, marginX, y);
      drawInvoiceField("Phone", phone, marginX + 300, y);
      y += 16;
      drawInvoiceField("Email", email, marginX, y);
      y += 20;

      /* Delivery address — wrapping, black label + charcoal value */
      const addrLabel = "Delivery Address";
      doc.setFont("times", "bold");
      doc.setTextColor(...BLACK);
      doc.text(`${addrLabel}:`, marginX, y);
      const addrLabelWidth = doc.getTextWidth(`${addrLabel}: `);
      doc.setFont("times", "normal");
      doc.setTextColor(...CHARCOAL);
      const addressLines = doc.splitTextToSize(address, pageW - marginX * 2 - addrLabelWidth);
      addressLines.slice(0, 2).forEach((line, i) => {
        doc.text(line, marginX + addrLabelWidth, y + i * 14);
      });

      y += (addressLines.length > 1 ? 32 : 16) + 10;
      y = Math.max(y, 286);

      /* Order summary — black header row, white / soft-grey alternating rows,
         fine #E5E5E5 grid lines */
      const separators = [250, 300, 410];
      const colRight = { qty: 295, price: 405, total: 542 };
      const ROW_H = 22;

      const drawTableHeader = (yPos) => {
        doc.setFillColor(...BLACK);
        doc.rect(marginX, yPos, pageW - marginX * 2, 24, "F");
        doc.setTextColor(...WHITE);
        doc.setFont("times", "bold");
        doc.setFontSize(10);
        doc.text("PRODUCT", marginX + 10, yPos + 16);
        doc.text("QTY", colRight.qty, yPos + 16, { align: "right" });
        doc.text("PRICE", colRight.price, yPos + 16, { align: "right" });
        doc.text("TOTAL", colRight.total, yPos + 16, { align: "right" });
        doc.setDrawColor(...GRID);
        doc.setLineWidth(0.4);
        doc.line(marginX, yPos + 24, pageW - marginX, yPos + 24);
      };

      drawTableHeader(y);
      y += 24;

      let rowIndex = 0;
      items.forEach(({ title, price, quantity }) => {
        if (y + ROW_H > pageH - 90) {
          doc.addPage();
          y = 60;
          drawTableHeader(y);
          y += 24;
          rowIndex = 0;
        }

        const rowTop = y;
        doc.setFillColor(rowIndex % 2 === 0 ? WHITE : GREY_ROW);
        doc.rect(marginX, rowTop, pageW - marginX * 2, ROW_H, "F");

        const unitPrice = formatPrice(price).replace(/^(AED|\u20B9)\s*/, "");
        const lineTotal = formatPrice(price * quantity).replace(/^(AED|\u20B9)\s*/, "");

        doc.setFont("times", "normal");
        doc.setFontSize(9.5);
        doc.setTextColor(...CHARCOAL);
        doc.text(String(title).slice(0, 44), marginX + 10, rowTop + 16);
        doc.text(String(quantity), colRight.qty, rowTop + 16, { align: "right" });
        doc.text(unitPrice, colRight.price, rowTop + 16, { align: "right" });
        doc.text(lineTotal, colRight.total, rowTop + 16, { align: "right" });

        doc.setDrawColor(...GRID);
        doc.setLineWidth(0.4);
        separators.forEach((x) => doc.line(x, rowTop, x, rowTop + ROW_H));
        doc.line(marginX, rowTop + ROW_H, pageW - marginX, rowTop + ROW_H);

        y = rowTop + ROW_H;
        rowIndex++;
      });

      /* Total — solid gold accent divider, bold black figures */
      y += 26;
      doc.setDrawColor(...GOLD);
      doc.setLineWidth(1.2);
      doc.line(marginX, y, pageW - marginX, y);
      y += 24;
      doc.setFont("times", "bold");
      doc.setFontSize(12);
      doc.setTextColor(...BLACK);
      doc.text("TOTAL", marginX, y);
      doc.text(formatPrice(totalPrice), pageW - marginX, y, { align: "right" });

      /* Footer — italic serif, soft charcoal grey */
      y += 44;
      doc.setFont("times", "italic");
      doc.setFontSize(10);
      doc.setTextColor(...FOOTER_GREY);
      doc.text("Thank you for choosing LUREÍ Dubai \u2014 your order is being prepared.", pageW / 2, y, { align: "center" });

      return doc;
    } catch (error) {
      console.error("[Invoice] generation failed:", error && error.message ? error.message : error);
      return null;
    }
  };

  /** Adds `count` business days to `from`, skipping Saturday and Sunday.
   *  Returns a Date on the target day. */
  const addBusinessDays = (from, count) => {
    const date = new Date(from.getTime());
    let remaining = count;
    while (remaining > 0) {
      date.setDate(date.getDate() + 1);
      const day = date.getDay();
      if (day !== 0 && day !== 6) remaining -= 1;
    }
    return date;
  };

  /** ISO yyyy-mm-dd for a Date, in local time (not UTC, which can shift
   *  the day for shoppers east or west of Greenwich). */
  const toISODate = (date) => {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return date.getFullYear() + "-" + month + "-" + day;
  };

  /** Standard quoted window: 2-3 business days out, as an ISO date. */
  const defaultDeliveryDateISO = () => toISODate(addBusinessDays(new Date(), 3));

  /* Past delivery dates are never a real request, so the native date picker
     blocks them instead of failing validation on submit. */
  const deliveryDateInput = $("#cust-delivery-date");
  if (deliveryDateInput) deliveryDateInput.min = toISODate(new Date());

  /* Bound only when the storefront checkout form is on the page: the admin
     dashboard and the admin login load this file for the shared helpers and
     must not have the script abort here. */
  if (checkoutForm) checkoutForm.addEventListener("submit", (event) => {
    event.preventDefault();
    event.stopPropagation();
    /* Double-submit guard: a second click / Enter press while the order is
       being written must never mint a second order reference and a second
       Sheet row. The guard is sticky until resetCheckoutView() opens the
       next checkout session. */
    if (checkoutForm.dataset.placingOrder === "1") return;
    checkoutForm.dataset.placingOrder = "1";
    if (!checkoutForm.checkValidity()) {
      checkoutForm.reportValidity();
      checkoutForm.dataset.placingOrder = "";
      return;
    }

    const name = $("#cust-name").value.trim();
    const phone = $("#cust-phone").value.trim();
    const emailInput = $("#cust-email");
    const email = emailInput ? emailInput.value.trim() : "N/A";
    const address = $("#cust-address").value.trim();
    const payment = document.querySelector('input[name="payment"]:checked').value;
    const paymentLabel = payment === "card" ? "Online Payment" : "Cash on Delivery";

    /* Requested delivery date. When the shopper leaves it blank we quote the
       standard 2-3 business day window as an ISO date, which is what the
       admin dashboard shows in its Req. Delivery Date column. */
    const requestedDeliveryDate = deliveryDateInput && deliveryDateInput.value
      ? deliveryDateInput.value
      : defaultDeliveryDateISO();

    const orderId = buildOrderReference();
    const items = [...cart];
    const totalPrice = cartTotal().toFixed(2);

    /* Success panel */
    const emailDd = $("#success-email");
    $("#checkout-order-ref").textContent = orderId;
    $("#success-name").textContent = name;
    $("#success-phone").textContent = phone;
    if (emailDd) emailDd.textContent = email;
    $("#success-address").textContent = address;
    $("#success-payment").textContent = paymentLabel;
    $("#success-total").textContent = formatPrice(totalPrice);

    /* Capture the current order globally so the modal's Download button can
       rebuild the jsPDF invoice reliably from memory — no stale closures
       or null doc references. */
    window.latestLureiOrder = {
      orderId,
      customerName: name,
      phone,
      email,
      address,
      payment: paymentLabel,
      items: [...cart],
      currency: currencyCode(),
      total: totalPrice,
    };

    /* Persist the placed order so the LUREÍ admin panel (admin-dashboard.html)
       can read real order objects instead of dummy data. Appended to the
       'lurei_orders' log; delivery status defaults to "pending". */
    /* Customer fields persist trimmed with a lowercased email (the "N/A"
       sentinel is kept as-is). */
    const orderRecord = {
      orderId,
      customerName: String(name || "").trim(),
      phone: String(phone || "").trim(),
      email: email === "N/A" ? email : String(email || "").trim().toLowerCase(),
      address: String(address || "").trim(),
      payment: paymentLabel,
      paymentMethod: payment,
      requestedDeliveryDate,
      items: cart.map((item) => ({
        title: item.title,
        price: item.price,
        quantity: item.quantity,
      })),
      /* Parsed from the numeric core so a formatted total ("AED 30.00")
         can never persist as NaN and vanish from the dashboard Revenue,
         Orders and Average Order Value cards. */
      totalAED: (() => {
        const match = String(totalPrice == null ? "" : totalPrice).match(/-?\d+(?:\.\d+)?/);
        const parsed = match ? Number(match[0]) : 0;
        return Number.isFinite(parsed) ? parsed : 0;
      })(),
      currencyAtOrder: currencyCode(),
      status: "pending",
      createdAt: new Date().toISOString(),
      /* Cleared only after insertOrder confirms the Sheet append. The admin
         dashboard merges still-pending local orders so the same-browser
         overview sees the order immediately. */
      _syncPending: true,
    };

    /* Plain-key aliases for consumers that read `total` / `date`: total
       mirrors totalAED and date mirrors createdAt. Code.gs picks known
       fields only, so these never reach the Sheet — they just keep every
       reader of the local record working off the same values. */
    orderRecord.total = orderRecord.totalAED;
    orderRecord.date = orderRecord.createdAt;

    try {
      const ORDERS_KEY = "lurei_orders";
      let stored = [];
      try {
        const parsed = JSON.parse(localStorage.getItem(ORDERS_KEY) || "[]");
        if (Array.isArray(parsed)) stored = parsed;
      } catch {}
      stored.push(orderRecord);
      localStorage.setItem(ORDERS_KEY, JSON.stringify(stored));
      try {
        window.dispatchEvent(
          new CustomEvent("lurei-orders-updated", {
            detail: { orderId: orderRecord.orderId, patch: { _syncPending: true } },
          })
        );
      } catch (dispatchError) {}
    } catch (storageError) {
      /* Storage can genuinely fail (private browsing, quota exceeded, storage
         disabled). Swallowing this loses the order silently while the customer
         still completes it on WhatsApp, so make the failure visible. */
      console.warn("[Orders] could not persist order locally:", storageError && storageError.message);
      if (typeof showLureiToast === "function") {
        showLureiToast(
          "Order not saved to the boutique dashboard. Please contact us with your order reference.",
          "error"
        );
      }
    }

    /* Mirror the order into the shared Google Sheet so it reaches the
       admin dashboard on any device, not just this browser.

       Deliberately not awaited: the shopper has already paid and the
       success panel and WhatsApp handoff must not wait on a network call.
       The same orderId is written here and in the local record, so the
       dashboard, the PDF invoice and the WhatsApp message all agree. */
    const updateLocalOrderSyncState = (orderId, patch) => {
      try {
        const ORDERS_KEY = "lurei_orders";
        let stored = [];
        try {
          const parsed = JSON.parse(localStorage.getItem(ORDERS_KEY) || "[]");
          if (Array.isArray(parsed)) stored = parsed;
        } catch {}
        let changed = false;
        const next = stored.map((row) => {
          if (!row || String(row.orderId) !== String(orderId)) return row;
          changed = true;
          return Object.assign({}, row, patch);
        });
        if (changed) {
          localStorage.setItem(ORDERS_KEY, JSON.stringify(next));
          try {
            window.dispatchEvent(
              new CustomEvent("lurei-orders-updated", { detail: { orderId: orderId, patch: patch } })
            );
          } catch {}
        }
      } catch (stateError) {
        console.warn("[Orders] could not update local sync state:", stateError && stateError.message);
      }
    };

    if (window.LureiBackend && typeof window.LureiBackend.insertOrder === "function") {
      window.LureiBackend.insertOrder(orderRecord)
        .then((result) => {
          if (result && result.skipped && result.reason === "not-configured") {
            updateLocalOrderSyncState(orderRecord.orderId, {
              _syncPending: true,
              _syncError: "Live Apps Script backend is not configured.",
            });
            window.LureiDebug.log("[Orders] Apps Script not configured; order kept in localStorage only.");
            if (typeof showLureiToast === "function") {
              showLureiToast(
                "Order saved on this device, but cloud dashboard sync is not configured. Keep your order reference.",
                "error"
              );
            }
            return;
          }
          updateLocalOrderSyncState(orderRecord.orderId, {
            _syncPending: false,
            _syncedAt: new Date().toISOString(),
            _syncError: "",
          });
        })
        .catch((uploadError) => {
          const uploadMessage = (uploadError && uploadError.message) || "Sheet upload failed";
          console.warn("[Orders] Sheet upload failed:", uploadMessage);
          updateLocalOrderSyncState(orderRecord.orderId, {
            _syncPending: true,
            _syncError: uploadMessage,
          });
          /* The local copy already exists and remains visible to the admin on
             this browser — tell the shopper live sync failed so they keep the
             reference and contact us if needed. */
          if (typeof showLureiToast === "function") {
            showLureiToast(
              "Order saved locally, but it could not be uploaded to the live dashboard. Please keep your order reference and contact us if it does not appear.",
              "error"
            );
          }
        });
    } else {
      updateLocalOrderSyncState(orderRecord.orderId, {
        _syncPending: true,
        _syncError: "Live Apps Script backend is unavailable.",
      });
      if (typeof showLureiToast === "function") {
        showLureiToast(
          "Order saved locally, but live dashboard sync is unavailable. Please keep your order reference.",
          "error"
        );
      }
    }

    /* Attach the explicit Download Official Invoice handler — a real,
       user-initiated gesture bypasses browser pop-up suppression. Fresh
       listeners only (cloneNode clears any stale bindings). */
    const modalDownloadBtn = document.getElementById("downloadPdfBtn");
    if (modalDownloadBtn) {
      modalDownloadBtn.replaceWith(modalDownloadBtn.cloneNode(true));
      const newDownloadBtn = document.getElementById("downloadPdfBtn");
      if (newDownloadBtn) {
        newDownloadBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();

          const order = window.latestLureiOrder;
          if (!order) return;

          try {
            const { jsPDF } = window.jspdf;
            const doc = new jsPDF();

            const INK = [17, 17, 17];        // #111111 deep black
            const WHITE = [255, 255, 255];
            const GOLD = [212, 175, 55];     // #D4AF37 metallic gold
            const CHARCOAL = [34, 34, 34];   // #222222 crisp charcoal body text
            const ROW_BAR = [26, 26, 26];    // #1A1A1A dark charcoal table bar
            const DIVIDER = [232, 216, 184]; // #E8D8B8 thin gold row dividers
            const GREY = [51, 51, 51];       // thank-you note
            const SOFT = [102, 102, 102];    // #666666 customer care line
            const symbol = order.currency === "INR" ? "Rs." : "AED";

            /* 1 — Sleek modern luxury header */
            doc.setFillColor(...INK);
            doc.rect(0, 0, 210, 32, "F");
            doc.setFont("times", "bold");
            doc.setFontSize(20);
            doc.setTextColor(...WHITE);
            doc.text("L U R E Í  D U B A I", 16, 21);
            doc.setFontSize(8.5);
            doc.setTextColor(...GOLD);
            doc.text("FINE JEWELLERY & ACCESSORIES", 16, 28);
            doc.setFontSize(9.5);
            doc.setTextColor(...WHITE);
            doc.text("OFFICIAL INVOICE", 194, 21, { align: "right" });
            doc.setDrawColor(...GOLD);
            doc.setLineWidth(0.5);
            doc.line(0, 32, 210, 32);

            /* 2 — Clean two-column metadata grid */
            let y = 54;
            doc.setFont("times", "bold");
            doc.setFontSize(9);
            doc.setTextColor(...GOLD);
            doc.text("CUSTOMER DETAILS", 16, y);
            doc.text("ORDER INFORMATION", 194, y, { align: "right" });

            y += 8;
            doc.setFont("times", "normal");
            doc.setFontSize(10);
            doc.setTextColor(...CHARCOAL);
            doc.text(order.customerName, 16, y);
            doc.text(`Order Reference: ${order.orderId}`, 194, y, { align: "right" });
            y += 5.5;
            doc.text(order.phone, 16, y);
            doc.text(`Order Date: ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}`, 194, y, { align: "right" });
            y += 5.5;
            doc.text(order.email, 16, y);
            doc.text(`Payment Method: ${order.payment}`, 194, y, { align: "right" });
            y += 6.5;
            const addrLines = doc.splitTextToSize(order.address, 92);
            addrLines.slice(0, 3).forEach((line, i) => {
              doc.text(line, 16, y + i * 5);
            });
            y += Math.min(addrLines.length, 3) * 5 + 6;

            /* 3 — Minimalist high-end product table */
            const tableX = 16;
            const tableW = 194;
            const rowH = 7.5;
            doc.setFillColor(...ROW_BAR);
            doc.rect(tableX, y, tableW - tableX, 8, "F");
            doc.setFont("times", "bold");
            doc.setFontSize(9);
            doc.setTextColor(...WHITE);
            doc.text("ITEM DESCRIPTION", tableX + 3, y + 5.5);
            doc.text("QTY", 130, y + 5.5, { align: "right" });
            doc.text("PRICE", 160, y + 5.5, { align: "right" });
            doc.text("TOTAL", tableW - 3, y + 5.5, { align: "right" });
            y += 8;

            doc.setFont("times", "normal");
            doc.setTextColor(...CHARCOAL);
            let calculatedSubtotal = 0;
            order.items.forEach((item) => {
              const qty = item.quantity || 1;
              const unitPrice = order.currency === "INR" ? Math.round(item.price * 26.08) : item.price;
              const itemTotal = unitPrice * qty;
              calculatedSubtotal += itemTotal;
              doc.text(String(item.title || "Jewellery Item").slice(0, 44), tableX + 3, y + 4.5);
              doc.text(String(qty), 130, y + 4.5, { align: "right" });
              doc.text(`${symbol} ${unitPrice}`, 160, y + 4.5, { align: "right" });
              doc.text(`${symbol} ${itemTotal}`, tableW - 3, y + 4.5, { align: "right" });
              doc.setDrawColor(...DIVIDER);
              doc.setLineWidth(0.2);
              doc.line(tableX, y + rowH, tableW, y + rowH);
              y += rowH;
            });

            /* 4 — Rich totals block (subtle gold-bordered container) */
            y += 4;
            const boxTop = y;
            const boxX = 108;
            doc.setDrawColor(...GOLD);
            doc.setLineWidth(0.4);
            doc.rect(boxX, boxTop, tableW - boxX, 30, "S");
            doc.setFont("times", "normal");
            doc.setFontSize(10);
            doc.setTextColor(...CHARCOAL);
            doc.text("Subtotal", boxX + 4, boxTop + 9);
            doc.text(`${symbol} ${calculatedSubtotal.toLocaleString()}`, tableW - 4, boxTop + 9, { align: "right" });
            doc.text("Shipping", boxX + 4, boxTop + 16);
            doc.text("Complimentary", tableW - 4, boxTop + 16, { align: "right" });
            doc.setFont("times", "bold");
            doc.setFontSize(12);
            doc.setTextColor(...INK);
            doc.text("Final Total", boxX + 4, boxTop + 25);
            doc.text(`${symbol} ${calculatedSubtotal.toLocaleString()}`, tableW - 4, boxTop + 25, { align: "right" });

            /* 5 — Balanced elegant footer */
            const footerY = 268;
            doc.setDrawColor(...GOLD);
            doc.setLineWidth(0.4);
            doc.line(16, footerY, 194, footerY);
            doc.setFont("times", "normal");
            doc.setFontSize(9.5);
            doc.setTextColor(...GREY);
            doc.text("Thank you for your order. We hope you love your piece.", 105, footerY + 8, { align: "center" });
            doc.setFontSize(8.5);
            doc.setTextColor(...SOFT);
            doc.text("Customer Care: +971 525303886 | LUREÍ Dubai", 105, footerY + 15, { align: "center" });

            doc.save(`LUREI_Invoice_${order.orderId}.pdf`);
          } catch (err) {
            console.error("jsPDF Execution Error:", err);
            alert("PDF generation in progress...");
          }
        });
      }
    }

    /* WhatsApp order message — clean plain text with zero asterisks,
       reliable \n newlines, and currency-aware items and total. */
    const currentCurrency = currencyCode();
    const formattedItems = items
      .map((item) => {
        const price = currentCurrency === "INR" ? Math.round(item.price * 26.08) : item.price;
        const currencySymbol = currentCurrency === "INR" ? "₹ " : "AED ";
        return `\u2022 ${item.title || "Item"} x${item.quantity || 1} \u2014 ${currencySymbol}${price}`;
      })
      .join("\n");

    const currencyLabel = currentCurrency === "INR" ? "₹ " : "AED ";
    const calculatedTotal = currentCurrency === "INR" ? Math.round(totalPrice * 26.08) : totalPrice;

    const waMessage =
`Hello LUREÍ Dubai Team,

I would like to place a new order:

Order Reference: ${orderId}
Customer Name: ${name}
Phone: ${phone}
Email: ${email}
Delivery Address: ${address}
Payment Choice: ${paymentLabel}

Selected Products:
${formattedItems}

Total Amount: ${currencyLabel}${calculatedTotal}

Note: I confirm my order and will download my Official PDF Invoice. Please confirm delivery timeline.

Thank you!`;

    const encodedWaUrl = `https://wa.me/971525303886?text=${encodeURIComponent(waMessage)}`;

    /* WhatsApp routing — opened safely (noopener) after a 500ms delay so the
       Order Placed panel renders first and the user-initiated PDF download
       is not affected by pop-up suppression. */
    setTimeout(() => {
      if (encodedWaUrl) {
        window.open(encodedWaUrl, "_blank", "noopener,noreferrer");
      }
    }, 500);

    /* Order alert email to lureiaccessories@gmail.com (FormSubmit) */
    fetchWithTimeout(
      `https://formsubmit.co/ajax/${CONFIG.CONTACT_EMAIL}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          name,
          email,
          phone,
          address,
          payment: paymentLabel,
          orderId,
          message: waMessage,
          _subject: `New LUREÍ order ${orderId} from ${name}`,
          _template: "table",
          _captcha: "false",
        }),
      },
      10000,
      "Order alert email service"
    )
      .then((response) => {
        if (!response.ok) {
          console.warn("[Orders] alert email service responded with HTTP " + response.status);
        }
      })
      .catch((error) => {
        console.warn("[Orders] alert email not sent:", error && error.message ? error.message : error);
      });

    /* Order SMS alert to the boutique (Brevo v3 SMS) */
    sendSmsAlert(
      `New LUREÍ order ${orderId}\n` +
        `Customer: ${name}\n` +
        `Phone: ${phone}\n` +
        `Total: AED ${totalPrice}\n` +
        `Payment: ${paymentLabel}`
    );

    checkoutForm.hidden = true;
    checkoutSuccess.hidden = false;

    cart = [];
    saveCart();
    updateBadge();
    renderCartItems();
  });

  const checkoutDoneBtn = $("#checkout-done");
  if (checkoutDoneBtn) {
    checkoutDoneBtn.addEventListener("click", () => {
      resetCheckoutView();
      closeCheckout();
    });
  }

  /* ------------------------------------------------------------------ *
   * 7c. Wishlist (localStorage + slide-out drawer)
   * ------------------------------------------------------------------ */
  const WISHLIST_STORAGE_KEY = "lurei_wishlist";

  const readWishlist = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(WISHLIST_STORAGE_KEY) || "[]");
      return normalizeShopperList(parsed, false);
    } catch {
      return [];
    }
  };

  let wishlist = readWishlist();

  const saveWishlist = () => {
    wishlist = normalizeShopperList(wishlist, false);
    try {
      localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(wishlist));
    } catch {}
  };

  const hasWishlist = (id) => wishlist.some((p) => String(p.id) === String(id));

  const toggleWishlist = (id, productDetails) => {
    const api = window.LureiCatalogue;
    if (!api || typeof api.isAddressableProductId !== "function") return;
    if (!api.isAddressableProductId(id)) return;
    const cleanId = String(id).trim();
    const index = wishlist.findIndex((p) => String(p.id) === cleanId);
    if (index !== -1) {
      wishlist.splice(index, 1);
    } else if (productDetails) {
      const clean =
        typeof api.sanitizeShopperItem === "function"
          ? api.sanitizeShopperItem(
              Object.assign({}, productDetails, { id: cleanId })
            )
          : null;
      if (!clean) return;
      wishlist.push({
        id: clean.id,
        title: clean.title,
        price: clean.price,
        image: clean.image,
      });
    }
    saveWishlist();
    syncWishlistHearts();
    renderWishlist();
    updateWishlistBadge();
  };

  const wishlistBadge = $(".wishlist-badge");

  const updateWishlistBadge = () => {
    if (!wishlistBadge) return;
    const count = wishlist.length;
    wishlistBadge.textContent = String(count);
    wishlistBadge.dataset.wishlistCount = String(count);
    wishlistBadge.classList.toggle("is-hidden", count === 0);
  };

  const syncWishlistHearts = () => {
    document.querySelectorAll(".wishlist-heart").forEach((heart) => {
      const active = hasWishlist(heart.dataset.wishlistAdd);
      heart.classList.toggle("is-wishlisted", active);
      const productName = heart.dataset.wishlistTitle || "item";
      heart.setAttribute("aria-label", `${active ? "Remove" : "Add"} ${productName} ${active ? "from" : "to"} wishlist`);
    });
  };

  const wishlistDrawerEl = $("#wishlistDrawer");
  const wishlistOverlayEl = $("#wishlist-overlay");
  const wishlistItemsEl = $("#wishlist-items");
  const wishlistCloseEl = $("#wishlist-close");

  const openWishlist = () => {
    renderWishlist();
    if (wishlistDrawerEl) wishlistDrawerEl.classList.add("is-open");
    if (wishlistOverlayEl) wishlistOverlayEl.classList.add("is-open");
    document.body.classList.add("lock-scroll");
  };

  const closeWishlist = () => {
    if (wishlistDrawerEl) wishlistDrawerEl.classList.remove("is-open");
    if (wishlistOverlayEl) wishlistOverlayEl.classList.remove("is-open");
    if (!overlay.classList.contains("is-open") && !modal.classList.contains("modal--open")) {
      document.body.classList.remove("lock-scroll");
    }
  };

  const buildWishlistEmpty = () => {
    const wrap = document.createElement("div");
    wrap.className = "wishlist-empty";
    wrap.innerHTML =
      '<span class="wishlist-empty__icon" aria-hidden="true">&#9825;</span>' +
      '<p class="wishlist-empty__title">Your Wishlist is Empty</p>' +
      '<p class="wishlist-empty__text">Tap the heart on any piece to save it here.</p>';
    return wrap;
  };

  const buildWishlistItem = (product) => {
    const item = document.createElement("div");
    item.className = "wishlist-item";
    item.dataset.id = product.id;

    const media = document.createElement("div");
    media.className = "wishlist-item__media";

    if (primaryImageOf(product)) {
      const img = document.createElement("img");
      img.alt = product.title;
      img.width = 72;
      img.height = 72;
      img.loading = "lazy";
      wireImage(img, product, () =>
        img.replaceWith(buildPlaceholder("wishlist-item__placeholder", product))
      );
      media.appendChild(img);
    } else {
      media.appendChild(buildPlaceholder("wishlist-item__placeholder", product));
    }

    const info = document.createElement("div");
    info.className = "wishlist-item__info";

    const title = document.createElement("p");
    title.className = "wishlist-item__title";
    title.textContent = product.title;

    const price = document.createElement("p");
    price.className = "wishlist-item__price";
    price.textContent = formatPrice(product.price);

    info.append(title, price);

    const actions = document.createElement("div");
    actions.className = "wishlist-item__actions";

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "wishlist-item__remove";
    remove.dataset.wishlistRemove = String(product.id);
    remove.setAttribute("aria-label", `Remove ${product.title} from wishlist`);
    remove.textContent = "Remove";

    const bag = document.createElement("button");
    bag.type = "button";
    bag.className = "wishlist-item__bag";
    bag.dataset.wishlistToBag = String(product.id);
    bag.innerHTML = `${CART_ICON}<span>Add to Bag</span>`;
    bag.setAttribute("aria-label", `Add ${product.title} to bag`);

    actions.append(remove, bag);
    item.append(media, info, actions);
    return item;
  };

  const renderWishlist = () => {
    if (!wishlistItemsEl) return;
    if (wishlistDrawerEl) wishlistDrawerEl.classList.toggle("is-empty", wishlist.length === 0);
    if (wishlist.length === 0) {
      wishlistItemsEl.replaceChildren(buildWishlistEmpty());
      return;
    }
    const fragment = document.createDocumentFragment();
    wishlist.forEach((product) => fragment.appendChild(buildWishlistItem(product)));
    wishlistItemsEl.replaceChildren(fragment);
  };

  /* ------------------------------------------------------------------ *
   * 8. Global event wiring (delegation + keyboard)
   * ------------------------------------------------------------------ */
  document.addEventListener("click", (event) => {
    const openWishBtn = event.target.closest("#wishlist-open");
    if (openWishBtn) {
      openWishlist();
      return;
    }

    const heartBtn = event.target.closest("[data-wishlist-add]");
    if (heartBtn) {
      const wishId = heartBtn.dataset.wishlistAdd;
      const product = catalogue.find((p) => String(p.id) === String(wishId));
      toggleWishlist(wishId, product || { id: wishId });
      return;
    }

    const wishRemoveBtn = event.target.closest("[data-wishlist-remove]");
    if (wishRemoveBtn) {
      toggleWishlist(wishRemoveBtn.dataset.wishlistRemove, null);
      return;
    }

    const toBagBtn = event.target.closest("[data-wishlist-to-bag]");
    if (toBagBtn) {
      closeWishlist();
      addToCart(toBagBtn.dataset.wishlistToBag);
      return;
    }

    const addBtn = event.target.closest("[data-add]");
    if (addBtn) {
      addToCart(addBtn.dataset.add);
      return;
    }

    const cartIcon = event.target.closest(".cart-btn");
    if (cartIcon) {
      openDrawer();
      return;
    }

    if (event.target === overlay) closeDrawer();
    if (event.target.closest("#cart-close")) closeDrawer();
    if (event.target === wishlistOverlayEl) closeWishlist();
    if (event.target.closest("#wishlist-close")) closeWishlist();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;

    if (!modal.hidden) {
      resetCheckoutView();
      closeCheckout();
      return;
    }

    if (drawer.classList.contains("is-open")) closeDrawer();
    if (wishlistDrawerEl && wishlistDrawerEl.classList.contains("is-open")) closeWishlist();
  });

  /* ------------------------------------------------------------------ *
   * 8b. Service modals — Contact & Customer Care (footer links)
   * ------------------------------------------------------------------ */
  const SERVICE_MODAL_HTML = `
    <div class="modal-overlay" id="contact-overlay" aria-hidden="true"></div>
    <div class="modal" id="contact-modal" role="dialog" aria-modal="true" aria-labelledby="contact-title" hidden>
      <div class="modal__card">
        <header class="modal__head">
          <h2 class="modal__title" id="contact-title">Contact Us</h2>
          <button class="modal__close" type="button" data-close-service="contact" aria-label="Close contact">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>
          </button>
        </header>
        <p class="checkout-success__note">Customer Care &mdash; lureiaccessories@gmail.com &bull; WhatsApp &amp; SMS &mdash; +971 52 530 3886. We reply within 24 hours.</p>
        <form class="checkout-form" id="contact-modal-form" data-lurei-contact onsubmit="return false;">
          <div class="field">
            <label class="field__label" for="contact-name">YOUR NAME</label>
            <input class="field__input" id="contact-name" name="name" type="text" placeholder="Your full name" autocomplete="name" required />
          </div>
          <div class="field">
            <label class="field__label" for="contact-email">EMAIL ADDRESS</label>
            <input class="field__input" id="contact-email" name="email" type="email" placeholder="you@email.com" autocomplete="email" required />
          </div>
          <div class="field">
            <label class="field__label" for="contact-phone">PHONE NUMBER</label>
            <input class="field__input" id="contact-phone" name="phone" type="tel" placeholder="+971 50 123 4567" autocomplete="tel" required />
          </div>
          <div class="field">
            <label class="field__label" for="contact-message">MESSAGE</label>
            <textarea class="field__input" id="contact-message" name="message" rows="4" placeholder="How can we help you?" required></textarea>
          </div>
          <button class="btn btn--checkout btn--checkout-block" type="submit">SEND MESSAGE</button>
        </form>
      </div>
    </div>

    <div class="modal-overlay" id="stores-overlay" aria-hidden="true"></div>
    <div class="modal" id="stores-modal" role="dialog" aria-modal="true" aria-labelledby="stores-title" hidden>
      <div class="modal__card">
        <header class="modal__head">
          <h2 class="modal__title" id="stores-title">Connect With Us</h2>
          <button class="modal__close" type="button" data-close-service="stores" aria-label="Close">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>
          </button>
        </header>
        <p class="checkout-success__note">LURE&Iacute; Dubai is an exclusive online jewellery store. We are always here to help you pick the perfect piece, answer questions, or track your order.</p>
        <div class="checkout-summary">
          <div class="checkout-summary__row"><span><strong>WhatsApp Support</strong></span><span>24/7 Digital Assistant</span></div>
          <p style="margin:0.4rem 0 0.8rem;font-size:0.8rem;color:var(--color-muted);">Instant help for order status, styling suggestions, and delivery queries.</p>
          <a class="btn btn--gold" style="width:100%;" href="https://wa.me/971525303886" target="_blank" rel="noopener noreferrer">Chat on WhatsApp</a>
        </div>
        <div class="checkout-summary">
          <div class="checkout-summary__row"><span><strong>Official Instagram</strong></span><span>Daily Styling Notes &amp; DMs</span></div>
          <p style="margin:0.4rem 0 0.8rem;font-size:0.8rem;color:var(--color-muted);">Follow us for new designs, video previews, and direct messages.</p>
          <a class="btn btn--gold" style="width:100%;" href="https://www.instagram.com/lurei.ae/" target="_blank" rel="noopener noreferrer">Visit Instagram (@lurei.ae)</a>
        </div>
      </div>
    </div>
  `;

  const buildServiceModals = () => {
    if (!document.getElementById("contact-modal")) {
      document.body.insertAdjacentHTML("beforeend", SERVICE_MODAL_HTML);
    }
  };

  const openServiceModal = (name) => {
    const overlayEl = document.getElementById(`${name}-overlay`);
    const modalEl = document.getElementById(`${name}-modal`);
    if (!overlayEl || !modalEl) return;
    closeServiceModals();
    if (drawer.classList.contains("is-open")) closeDrawer();
    if (wishlistDrawerEl && wishlistDrawerEl.classList.contains("is-open")) closeWishlist();
    overlayEl.classList.add("is-open");
    modalEl.hidden = false;
    modalEl.classList.add("modal--open");
    document.body.style.overflow = "hidden";
  };

  const closeServiceModals = () => {
    ["contact", "stores"].forEach((name) => {
      const overlayEl = document.getElementById(`${name}-overlay`);
      const modalEl = document.getElementById(`${name}-modal`);
      if (modalEl) modalEl.hidden = true;
      if (overlayEl) overlayEl.classList.remove("is-open");
    });
    document.body.style.overflow = "";
  };

  /* Sleek brand toast — injected locally, no shared styles touched */
  const showAppToast = (message) => {
    let toast = $("#app-toast");
    if (!toast) {
      const style = document.createElement("style");
      style.textContent =
        "#app-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%) translateY(20px);z-index:999;" +
        "background:#1A1815;color:#FAF8F5;font-family:'Plus Jakarta Sans',sans-serif;font-size:0.82rem;font-weight:500;" +
        "letter-spacing:0.02em;line-height:1.5;padding:0.85rem 1.4rem;border-radius:999px;" +
        "border:1px solid rgba(197,160,89,0.55);box-shadow:0 18px 40px -18px rgba(26,26,26,0.65);" +
        "opacity:0;pointer-events:none;transition:opacity 0.35s ease, transform 0.35s ease;max-width:min(92vw, 540px);text-align:center}" +
        "#app-toast.is-visible{opacity:1;transform:translateX(-50%) translateY(0)}";
      document.head.appendChild(style);
      toast = document.createElement("div");
      toast.id = "app-toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("is-visible");
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => toast.classList.remove("is-visible"), 5200);
  };

  /* Multi-channel inquiry — WhatsApp redirect + Email (FormSubmit) + SMS webhook */
  const handleLureiContactSubmit = (event) => {
    event.preventDefault();
    event.stopPropagation();

    const form = event.target;
    if (form.dataset && form.dataset.sending === "1") return;

    if (form.checkValidity && !form.checkValidity()) {
      if (form.reportValidity) form.reportValidity();
      return;
    }

    if (form.dataset) form.dataset.sending = "1";
    const submitBtn = form.querySelector('button[type="submit"]');
    const originalSubmitHTML = submitBtn ? submitBtn.innerHTML : "";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.setAttribute("aria-busy", "true");
      submitBtn.textContent = "SENDING...";
    }
    const restoreSubmit = () => {
      if (submitBtn && submitBtn.isConnected) {
        submitBtn.disabled = false;
        submitBtn.removeAttribute("aria-busy");
        submitBtn.innerHTML = originalSubmitHTML;
      }
      if (form.dataset) form.dataset.sending = "";
    };

    const field = (name) => {
      const el = form.querySelector(`[name="${name}"]`);
      return el ? String(el.value || "").trim() : "";
    };
    const name = field("name");
    const email = field("email");
    const phone = field("phone");
    const message = field("message") || "No message provided.";

    /* Trigger 1 — WhatsApp redirect with pre-filled inquiry template */
    const messageTemplate =
      `Hello LUREÍ Dubai Team,\n\n` +
      `My name is ${name}.\n\n` +
      `Inquiry:\n${message}\n\n` +
      `Kindly reach back to me using my details below:\n` +
      `• Email: ${email}\n` +
      `• Phone: ${phone}\n\n` +
      `Thank you!`;

    const waUrl = `https://wa.me/971525303886?text=${encodeURIComponent(messageTemplate)}`;
    window.open(waUrl, "_blank", "noopener,noreferrer");

    /* Trigger 2 — Email alert to lureiaccessories@gmail.com (FormSubmit AJAX) */
    fetchWithTimeout(
      `https://formsubmit.co/ajax/${CONFIG.CONTACT_EMAIL}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          name,
          email,
          phone,
          message,
          _subject: `New LUREÍ Dubai customer inquiry from ${name}`,
          _template: "table",
          _body: messageTemplate,
          _captcha: "false",
        }),
      },
      10000,
      "Contact email service"
    )
      .then((response) => {
        if (!response.ok) {
          console.warn("[Contact] inquiry email service responded with HTTP " + response.status);
        }
      })
      .catch((error) => {
        console.warn("[Contact] inquiry email not sent:", error && error.message ? error.message : error);
      })
      .finally(restoreSubmit);

    /* Trigger 3 — SMS alert to the boutique (Brevo v3 SMS) */
    sendSmsAlert(
      `LUREÍ customer inquiry from ${name}: ${message} — reach back at ${phone}`
    );

    showAppToast(
      "Message sent. We reply within 24 hours."
    );

    form.reset();

    if (form.closest(".modal")) setTimeout(closeServiceModals, 600);
  };

  const bindServiceModals = () => {
    buildServiceModals();

    document.addEventListener("submit", (event) => {
      if (event.target.matches("form[data-lurei-contact]")) {
        handleLureiContactSubmit(event);
      }
    });

    document.addEventListener("click", (event) => {
      const opener = event.target.closest("[data-open-service]");
      if (opener) {
        event.preventDefault();
        openServiceModal(opener.dataset.openService);
        return;
      }
      const closer = event.target.closest("[data-close-service]");
      if (closer) {
        event.preventDefault();
        closeServiceModals();
        return;
      }
      const serviceModalEl = event.target.closest("[id$='-modal']");
      if (serviceModalEl && event.target === serviceModalEl) closeServiceModals();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeServiceModals();
    });
  };

  /* In-page anchors — smooth scroll with shared CSS fallback */
  const bindSmoothAnchors = () => {
    document.addEventListener("click", (event) => {
      const anchor = event.target.closest('a[href^="#"]');
      if (!anchor) return;
      const hrefAttr = anchor.getAttribute("href");
      if (hrefAttr === "#" || anchor.hasAttribute("data-open-service")) return;
      const anchorTarget = document.getElementById(hrefAttr.slice(1));
      if (!anchorTarget) return;
      event.preventDefault();
      anchorTarget.scrollIntoView({ behavior: "smooth", block: "start" });
      /* Only the hash changes: rebuilding the URL from hrefAttr alone would
         drop the current path AND query string, collapsing parameters the page
         depends on - most importantly collections.html?editMode=true, which
         would silently strip the admin editor from the address bar. */
      if (history.replaceState) {
        history.replaceState(null, "", window.location.pathname + window.location.search + hrefAttr);
      }
    });
  };

  /* ------------------------------------------------------------------ *
   * 9. Data loading (Google Sheets via Apps Script; fail-closed)
   * ------------------------------------------------------------------ */
  /* Goes through the shared backend client rather than building its own URL, so
     there is a single place that knows the Apps Script action contract. */
  const fetchFromSheets = async () => {
    const result = await window.LureiBackend.fetchProductsResult();
    const rawRows = Array.isArray(result.products) ? result.products : [];
    const meta = result.meta || {};
    const products = normalizeProducts(rawRows);
    /* A verified 0-row Products sheet answers {"products":[]} with HTTP 200.
       That is an explicit empty catalogue, not a transport failure: the
       storefront keeps its verified local catalogue silently. Only rows that
       exist but fail validation/inactive filtering still fail closed. */
    const explicitEmpty = !!result.explicitEmpty && rawRows.length === 0;
    if (!products.length && !explicitEmpty) {
      let message = "Sheets API returned no usable products.";
      const parts = [];
      if (meta.reason) parts.push(String(meta.reason));
      if (meta.message) parts.push(String(meta.message));
      if (meta.sheetName) parts.push('sheet "' + meta.sheetName + '"');
      if (meta.rowCount !== undefined) parts.push("rows=" + meta.rowCount);
      if (meta.rejectedCount) parts.push("rejected=" + meta.rejectedCount);
      if (meta.skippedInactiveCount) {
        parts.push("inactive=" + meta.skippedInactiveCount);
      }
      if (Array.isArray(meta.rejectedSamples) && meta.rejectedSamples.length) {
        const sample = meta.rejectedSamples[0] || {};
        const sampleText = [
          sample.row !== undefined ? "row " + sample.row : "",
          sample.id ? "id " + sample.id : "",
          sample.title ? '"' + sample.title + '"' : "",
          sample.reason ? String(sample.reason) : "",
        ]
          .filter(Boolean)
          .join(" ");
        if (sampleText) parts.push("first rejection: " + sampleText);
      }
      if (parts.length) message += " (" + parts.join("; ") + ")";
      throw new Error(message);
    }
    return { products, explicitEmpty, meta };
  };

  const CATALOGUE_LOAD_BANNER_ID = "lurei-catalogue-load-banner";
  const dismissCatalogueLoadBanner = () => {
    const existing = document.getElementById(CATALOGUE_LOAD_BANNER_ID);
    if (existing) existing.remove();
  };
  /* Persistent, dismiss-free failure banner: a live catalogue load failure is
     never allowed to fail silently behind a cached shelf. Retry re-runs the
     exact live fetch + merge path. */
  const showCatalogueLoadBanner = (message, onRetry, options) => {
    dismissCatalogueLoadBanner();
    const soft = !!(options && options.soft);
    const banner = document.createElement("div");
    banner.id = CATALOGUE_LOAD_BANNER_ID;
    banner.setAttribute("role", soft ? "status" : "alert");
    banner.setAttribute("aria-live", soft ? "polite" : "assertive");
    banner.style.cssText = soft
      ? "position:fixed;top:0;left:0;right:0;z-index:2147483000;" +
        "display:flex;align-items:center;justify-content:center;gap:14px;flex-wrap:wrap;" +
        "padding:10px 18px;background:#FFF4D6;color:#5C4308;font:600 13px/1.4 system-ui,sans-serif;" +
        "text-align:center;box-shadow:0 4px 18px rgba(0,0,0,.16);"
      : "position:fixed;top:0;left:0;right:0;z-index:2147483000;" +
        "display:flex;align-items:center;justify-content:center;gap:14px;flex-wrap:wrap;" +
        "padding:12px 18px;background:#7f1d1d;color:#fff;font:600 13px/1.4 system-ui,sans-serif;" +
        "text-align:center;box-shadow:0 4px 18px rgba(0,0,0,.28);";
    const text = document.createElement("span");
    text.textContent = message;
    banner.appendChild(text);
    if (typeof onRetry === "function") {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "RETRY";
      button.style.cssText =
        "border:1px solid " + (soft ? "rgba(92,67,8,.55)" : "rgba(255,255,255,.7)") +
        ";background:transparent;color:" + (soft ? "#5C4308" : "#fff") +
        ";font:700 12px/1 system-ui,sans-serif;letter-spacing:.08em;padding:8px 14px;" +
        "border-radius:999px;cursor:pointer;";
      button.addEventListener("click", () => {
        if (button.disabled) return;
        button.disabled = true;
        button.textContent = "RETRYING...";
        Promise.resolve(onRetry()).catch(() => {});
      });
      banner.appendChild(button);
    }
    (document.body || document.documentElement).appendChild(banner);
  };

  /* ------------------------------------------------------------------ *
   * 10. Boot
   * ------------------------------------------------------------------ */
  /* The storefront editor (defined above) layers locally owned changes
     over whichever defaults are used here, so admin edits survive a page
     reload and are never discarded by a Google Sheets refresh. */
  const catalogueStore = window.LureiCatalogue || null;

  /* Union two default catalogues by id (falling back to normalized title).
     Incoming rows update fields, but a live sync row without a stored photo
     (only a slug guess, so `images` is empty) can never blank a valid cached
     image/gallery already held on-device. */
  const mergeCatalogueDefaults = (baseList, incomingList) => {
    const merged = [];
    const byId = {};
    const byTitle = {};
    const titleKey = (value) =>
      String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

    (Array.isArray(baseList) ? baseList : []).forEach((raw) => {
      const product = cleanCatalogueRow(raw);
      if (!product) return;
      const idKey = String(product.id);
      if (Object.prototype.hasOwnProperty.call(byId, idKey)) return;
      const index = merged.length;
      merged.push(product);
      byId[idKey] = index;
      const key = titleKey(product.title);
      if (key) byTitle[key] = index;
    });

    (Array.isArray(incomingList) ? incomingList : []).forEach((raw) => {
      const product = cleanCatalogueRow(raw);
      if (!product) return;
      const idKey = String(product.id);
      const key = titleKey(product.title);
      let index = Object.prototype.hasOwnProperty.call(byId, idKey)
        ? byId[idKey]
        : undefined;
      if (index === undefined && key && Object.prototype.hasOwnProperty.call(byTitle, key)) {
        index = byTitle[key];
      }

      if (index === undefined) {
        index = merged.length;
        merged.push(product);
      } else {
        const current = merged[index] || {};
        const api = window.LureiCatalogue;
        const row = Object.assign({}, current, product, { id: current.id });
        const sanitizeImageValue =
          api && typeof api.sanitizeImage === "function"
            ? (value) => api.sanitizeImage(value) || ""
            : () => "";
        const sanitizeGalleryValue =
          api && typeof api.sanitizeImages === "function"
            ? (value) => api.sanitizeImages(value) || []
            : () => [];
        const incomingImage = sanitizeImageValue(product.image);
        const incomingGallery = sanitizeGalleryValue(product.images);
        if (!incomingImage && !incomingGallery.length) {
          const cachedImage = sanitizeImageValue(current.image);
          const cachedGallery = sanitizeGalleryValue(current.images);
          if (cachedImage) row.image = cachedImage;
          else if (cachedGallery.length) row.image = cachedGallery[0];
          if (cachedGallery.length) row.images = cachedGallery;
        } else if (!incomingImage && incomingGallery.length) {
          row.image = incomingGallery[0];
        }
        const next = cleanCatalogueRow(row);
        if (!next) return;
        merged[index] = next;
      }
      if (!Object.prototype.hasOwnProperty.call(byId, idKey)) byId[idKey] = index;
      if (key) byTitle[key] = index;
    });
    return merged;
  };

  const applyCatalogue = (defaults) => {
    seedCatalogue(catalogueStore ? catalogueStore.resolve(defaults) : defaults);
  };

  /* admin-dashboard.html and admin-login.html load this same bundle purely for
     the catalogue store and the backend client - neither carries storefront
     markup. Every storefront-only binding below is gated on this. */
  const hasStorefrontMarkup = () =>
    !!document.querySelector(
      ".cart-drawer, #cart-drawer, #products-container, #collections-container"
    );

  (async () => {
    /* The frozen default vault guarantees the shelf never renders empty on a
       fresh deployment or storage reset: recoverFromAllStorage() below takes
       priority when live storage holds anything, and this list is the last
       line of defence when it does not. */
    const defaults = DEFAULT_VERIFIED_VAULT;
    if (catalogueStore && typeof catalogueStore.setDefaults === "function") catalogueStore.setDefaults(defaults);

    const isStorefront = hasStorefrontMarkup();

    /* Deep storage recovery: scan every localStorage key and IndexedDB record
       for owner-added products, merge them, and write the authoritative
       catalogue back to all layers. Recovered products take absolute priority
       and render immediately — no fallback dummy data can ever hide them. */
    var recoveredProducts = [];
    if (catalogueStore && typeof catalogueStore.recoverFromAllStorage === "function") {
      recoveredProducts = await catalogueStore.recoverFromAllStorage();
    }

    /* Also promote any newer IndexedDB payload into localStorage. */
    if (catalogueStore && typeof catalogueStore.hydrateFromIndexedDb === "function") {
      await catalogueStore.hydrateFromIndexedDb();
    }

    /* Recovered products layer over the built-in defaults: the shelf starts
       with the full owner catalogue while recovered additions/edits keep
       priority. Live Sheets rows merge into this same evolving base, never
       replacing it with a stale closure value. */
    var currentDefaults = recoveredProducts.length
      ? mergeCatalogueDefaults(defaults, recoveredProducts)
      : defaults.slice();
    if (catalogueStore && typeof catalogueStore.setDefaults === "function") {
      catalogueStore.setDefaults(currentDefaults);
    }

    /* Paint the verified local catalogue immediately while the live Sheet is
       requested, so a slow backend does not block first paint. Any live load
       failure surfaces the persistent Retry banner below instead of failing
       silently. */
    if (isStorefront) {
      bindFilters();
      bindCollectionTools();
      bindLoadMore();
      bindCurrencySwitcher();
      syncCurrencySelectors();
      renderPriceFilterOptions();

      const activeParams = new URLSearchParams(window.location.search);
      const selectedCat = activeParams.get("category");
      if (selectedCat && Object.prototype.hasOwnProperty.call(FILTERS, selectedCat)) {
        activeFilter = selectedCat;
      }

      applyCatalogue(currentDefaults);
      applyFilter(activeFilter);
      renderCartItems();
      resetCheckoutView();

      /* Keeps this tab in step with the admin tab and with any other tab that
         the store change came from. Always resolves against the CURRENT live
         defaults, never a stale bootstrap snapshot. */
      if (catalogueStore && typeof catalogueStore.subscribe === "function") {
        catalogueStore.subscribe(() => applyCatalogue(currentDefaults));
      }
    }

    let liveLoadInFlight = null;
    let liveLoadRetryTimer = null;
    let liveLoadRetryDelayMs = 5000;
    const clearLiveLoadRetryTimer = () => {
      if (liveLoadRetryTimer) clearTimeout(liveLoadRetryTimer);
      liveLoadRetryTimer = null;
      liveLoadRetryDelayMs = 5000;
    };
    const armLiveLoadRetry = () => {
      if (liveLoadRetryTimer) return;
      const delay = liveLoadRetryDelayMs;
      liveLoadRetryDelayMs = Math.min(60000, Math.round(liveLoadRetryDelayMs * 1.7));
      liveLoadRetryTimer = setTimeout(() => {
        liveLoadRetryTimer = null;
        loadLiveCatalogue();
      }, delay);
    };
    const loadLiveCatalogue = () => {
      if (liveLoadInFlight) return liveLoadInFlight;
      liveLoadInFlight = (async () => {
        try {
          const fetchGeneration =
            catalogueStore && typeof catalogueStore.mutationGeneration === "function"
              ? catalogueStore.mutationGeneration()
              : 0;
          const result = await fetchFromSheets();
          const live = Array.isArray(result.products) ? result.products : [];
          const meta = result.meta || {};
          /* A local add/edit/delete/restore that happened while this request
             was in flight makes the response stale: discard it rather than
             re-merging deleted rows or re-applying old tombstones. */
          const currentGeneration =
            catalogueStore && typeof catalogueStore.mutationGeneration === "function"
              ? catalogueStore.mutationGeneration()
              : 0;
          if (currentGeneration !== fetchGeneration) {
            clearLiveLoadRetryTimer();
            dismissCatalogueLoadBanner();
            window.LureiDebug.log(
              "Discarding stale live catalogue response (local catalogue changed during fetch)."
            );
            return { ok: true, stale: true, count: live.length, meta: meta };
          }
          let tombstoneResult = { removed: [], skipped: [] };
          if (catalogueStore && typeof catalogueStore.applyServerTombstones === "function") {
            tombstoneResult = catalogueStore.applyServerTombstones(meta) || tombstoneResult;
          }
          if (tombstoneResult.removed && tombstoneResult.removed.length) {
            const deletedLookup = {};
            tombstoneResult.removed.forEach((id) => {
              deletedLookup[String(id)] = true;
            });
            currentDefaults = currentDefaults.filter(
              (product) => !deletedLookup[String(product && product.id)]
            );
          }
          if (result.explicitEmpty) {
            if (catalogueStore && typeof catalogueStore.setDefaults === "function") {
              catalogueStore.setDefaults(currentDefaults);
            }
            /* Verified empty Products sheet: keep the last verified local
               catalogue, clear any stale failure banner, no error toast. */
            clearLiveLoadRetryTimer();
            dismissCatalogueLoadBanner();
            window.LureiDebug.log(
              "LUREÍ Products sheet is empty; keeping verified local catalogue."
            );
            try {
              window.dispatchEvent(
                new CustomEvent("lurei-catalogue-live-updated", {
                  detail: { count: 0, explicitEmpty: true, meta: meta },
                })
              );
            } catch (dispatchError) {}
            return { ok: true, count: 0, explicitEmpty: true, meta: meta };
          }
          /* Reconcile live rows over any stale local overrides first so a
             server-side edit always wins on load (pending mutations in the
             sync queue are preserved). Then merge the live Sheet over the
             current defaults so built-in and recovered pieces are never
             dropped, purged rows (already filtered by normalizeProducts)
             never resurrect, and local cached images survive a
             blank/truncated Sheets image cell. */
          if (catalogueStore && typeof catalogueStore.reconcileLiveProducts === "function") {
            try {
              catalogueStore.reconcileLiveProducts(live);
            } catch (reconcileError) {
              window.LureiDebug.log(
                "Live catalogue reconcile skipped:",
                (reconcileError && reconcileError.message) || String(reconcileError)
              );
            }
          }
          currentDefaults = mergeCatalogueDefaults(currentDefaults, live);
          if (catalogueStore && typeof catalogueStore.setDefaults === "function") {
            /* setDefaults notifies subscribers synchronously, which re-renders
               the storefront; admin pages re-read from the event below. */
            catalogueStore.setDefaults(currentDefaults);
          } else if (isStorefront) {
            applyCatalogue(currentDefaults);
          }
          clearLiveLoadRetryTimer();
          dismissCatalogueLoadBanner();
          window.LureiDebug.log("LUREÍ products loaded from Google Sheets.");
          try {
            window.dispatchEvent(
              new CustomEvent("lurei-catalogue-live-updated", {
                detail: { count: live.length, explicitEmpty: false, meta: meta },
              })
            );
          } catch (dispatchError) {}
          return { ok: true, count: live.length, explicitEmpty: false, meta: meta };
        } catch (error) {
          const detail = (error && error.message) || String(error || "Unknown error");
          const hasLocalCatalogue =
            (Array.isArray(currentDefaults) && currentDefaults.length > 0) ||
            !!(catalogueStore && typeof catalogueStore.resolve === "function" &&
              (() => { try { return catalogueStore.resolve(currentDefaults).length > 0; } catch (e) { return false; } })());
          if (hasLocalCatalogue) {
            /* Cached/local catalogue is already painted: keep the shelf usable
               and refresh quietly in the background instead of a red alarm. */
            const softMessage =
              "Showing saved catalogue — refreshing live data in the background.";
            showCatalogueLoadBanner(softMessage, () => loadLiveCatalogue(), { soft: true });
            armLiveLoadRetry();
            window.LureiDebug.log("LUREÍ live catalogue refresh deferred:", detail);
            try {
              window.dispatchEvent(
                new CustomEvent("lurei-catalogue-load-failed", {
                  detail: { error: detail, soft: true },
                })
              );
            } catch (dispatchError) {}
            return { ok: false, error: detail, soft: true };
          }
          const message =
            "Live catalogue could not be loaded from Google Sheets: " + detail +
            " Showing the last verified local catalogue only.";
          showCatalogueLoadBanner(message, () => loadLiveCatalogue());
          armLiveLoadRetry();
          if (typeof showLureiToast === "function") {
            showLureiToast(message, "error");
          }
          window.LureiDebug.log("LUREÍ live catalogue load failed:", detail);
          try {
            window.dispatchEvent(
              new CustomEvent("lurei-catalogue-load-failed", {
                detail: { error: detail, soft: false },
              })
            );
          } catch (dispatchError) {}
          return { ok: false, error: detail };
        } finally {
          liveLoadInFlight = null;
        }
      })();
      return liveLoadInFlight;
    };
    const initialLiveLoad = loadLiveCatalogue();
    if (typeof window.LureiCatalogue === "object" && window.LureiCatalogue) {
      window.LureiCatalogue.reloadLiveCatalogue = loadLiveCatalogue;
    }
    await initialLiveLoad;
  })();

  document.addEventListener("DOMContentLoaded", () => {
    /* Footer year */
    const yearEl = $("[data-year]");
    if (yearEl) yearEl.textContent = new Date().getFullYear();

    /* Header search — redirect to collections with fluid auto-focus */
    const searchBtn = $('.icon-btn[aria-label="Search"]');
    if (searchBtn) {
      searchBtn.addEventListener("click", () => {
        if ($("#product-search")) {
          const searchInput = $("#product-search");
          searchInput.scrollIntoView({ behavior: "smooth", block: "center" });
          setTimeout(() => searchInput.focus(), 450);
        } else {
          window.location.href = "collections.html?focusSearch=true";
        }
      });
    }

    /* Auto-focus: collections.html?focusSearch=true -> smooth scroll + focus */
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get("focusSearch") === "true") {
      const searchInput =
        document.getElementById("product-search") ||
        document.getElementById("search-input") ||
        document.querySelector(".collection-search__input") ||
        document.querySelector(".search-input");
      if (searchInput) {
        searchInput.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(() => searchInput.focus(), 400);
      }
    }

    /* Wishlist — restore heart states, badge, and drawer on load */
    syncWishlistHearts();
    updateWishlistBadge();
    renderWishlist();

    /* Hero image fallback (local model.jpg may not exist yet) */
    const heroImg = $("#hero-model");
    if (heroImg) {
      heroImg.addEventListener(
        "error",
        () => {
          if (!heroImg.dataset.fallbackApplied && heroImg.dataset.fallbackSrc) {
            heroImg.dataset.fallbackApplied = "1";
            heroImg.src = heroImg.dataset.fallbackSrc;
          }
        },
        { once: false }
      );
    }

    /* Mobile navigation */
    const toggle = $(".nav-toggle");
    const nav = $(".nav");
    if (toggle && nav) {
      toggle.addEventListener("click", () => {
        const open = nav.classList.toggle("nav--open");
        toggle.setAttribute("aria-expanded", String(open));
      });
    }

    /* Footer service modals (Contact / Stores) + in-page smooth anchors */
    bindServiceModals();
    bindSmoothAnchors();

    /* Newsletter form — Formspree onto lureiaccessories@gmail.com, with a
       Brevo welcome-email fallback while FORMSPREE_FORM_ID is unset.
       Single validated listener, trimmed sanitized payload, loading state. */
    const form = $("#newsletter-form");
    const newsletterNote = $("#newsletter-note");
    if (form) {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (form.dataset && form.dataset.submitting === "1") return;

        const nameInput = form.querySelector("#newsletter-name");
        const emailInput = form.querySelector("#newsletter-email");
        const nameValue = nameInput ? nameInput.value.trim() : "";
        const emailValue = emailInput ? emailInput.value.trim() : "";

        const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailValue);
        if (!emailValid) {
          showLureiToast("Please enter a valid email address.", "error");
          if (emailInput) emailInput.focus();
          return;
        }

        const submitBtn = form.querySelector("#newsletter-submit");
        const originalButtonHTML = submitBtn ? submitBtn.innerHTML : "";
        if (form.dataset) form.dataset.submitting = "1";
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.setAttribute("aria-busy", "true");
          submitBtn.innerHTML = "SUBSCRIBING...";
        }

        let sendPromise;
        if (FORMSPREE_FORM_ID) {
          /* Formspree: forwards subscriber data straight to the linked inbox. */
          sendPromise = fetchWithTimeout(
            "https://formspree.io/f/" + FORMSPREE_FORM_ID,
            {
              method: "POST",
              headers: {
                "accept": "application/json",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                name: nameValue || "Valued Customer",
                email: emailValue,
                _subject: "New LUREÍ Circle subscriber",
              }),
            },
            12000,
            "Newsletter service"
          )
            .then((response) => {
              if (!response.ok) {
                return response.json().catch(() => null).then((err) => {
                  const detail =
                    (err && err.errors && err.errors.map((e) => e.message).join(", ")) ||
                    (err && err.error) ||
                    "Formspree responded with status " + response.status;
                  throw new Error(detail);
                });
              }
            });
        } else if (!BREVO_CONFIG.apiKey) {
          sendPromise = Promise.reject(
            new Error("Newsletter service is not configured (missing window.LUREI_BREVO_API_KEY).")
          );
        } else {
          /* Brevo fallback — welcome email while FORMSPREE_FORM_ID is unset. */
          const displayName = nameValue || "Valued Customer";
          const htmlContent =
            "<div style='font-family:Arial,sans-serif;padding:30px;max-width:600px;margin:0 auto;border:1px solid #eeeeee;'>" +
            "<h1 style='color:#d4af37;text-align:center;'>L U R E &Iacute;</h1>" +
            "<p style='text-align:center;color:#777;'>DUBAI &bull; FINE JEWELRY</p>" +
            "<hr style='border:0;border-top:1px solid #eee;margin:20px 0;'>" +
            "<p>Welcome to LURE&Iacute; Circle, <strong>" + displayName + "</strong>!</p>" +
            "<p>Thank you for subscribing to our exclusive styling updates.</p>" +
            "<p style='color:#999;margin-top:30px;'>Best regards,<br><strong>LURE&Iacute; Team</strong></p></div>";

          const payload = {
            sender: { name: "LUREÍ Dubai", email: "lureiaccessories.s925@gmail.com" },
            to: [{ email: emailValue, name: displayName }],
            subject: "Welcome to LUREÍ Circle!",
            htmlContent: htmlContent,
          };

          sendPromise = fetchWithTimeout(
            BREVO_CONFIG.endpoint,
            {
              method: "POST",
              headers: {
                "accept": "application/json",
                "api-key": BREVO_CONFIG.apiKey,
                "content-type": "application/json",
              },
              body: JSON.stringify(payload),
            },
            12000,
            "Newsletter service"
          ).then((response) => {
            if (!response.ok) {
              return response.json().catch(() => null).then((err) => {
                throw new Error((err && err.message) || "Brevo responded with status " + response.status);
              });
            }
          });
        }

        sendPromise
          .then(() => {
            showLureiToast("Thank you for subscribing!");
            if (newsletterNote) newsletterNote.hidden = false;
            form.reset();
          })
          .catch((error) => {
            console.error("[Newsletter] send failed:", error && error.message ? error.message : error);
            showLureiToast("Something went wrong. Please try again.", "error");
          })
          .finally(() => {
            if (form.dataset) form.dataset.submitting = "";
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.removeAttribute("aria-busy");
              submitBtn.innerHTML = originalButtonHTML;
            }
          });
      });
    }

    /* ------------------------------------------------------------------ *
     * 10b. Account auth — Google One-Tap + Auth Modal + profile badge
     * ------------------------------------------------------------------ */
    const GOOGLE_CLIENT_ID = ""; // TODO: paste your Google Cloud OAuth Client ID here
    const AUTH_STORAGE_KEY = "lurei_user";
    /* Admin preview state. grantAdminSession() raises this on a successful
       Admin Access sign-in; the navbar badge and the Administrator card are
       driven off it, so an admin who lands straight on index.html is
       recognised as an admin without authenticating again. */
    const ADMIN_PREVIEW_KEY = "isAdminLoggedIn";

    const authModal = document.getElementById("auth-modal");
    const authClose = document.getElementById("auth-close");
    const authGuest = document.getElementById("auth-guest");
    const navProfileBtn = document.getElementById("nav-profile");
    const authTabs = Array.from(document.querySelectorAll(".auth-tab"));
    const signInForm = document.getElementById("auth-signin-form");
    const createForm = document.getElementById("auth-create-form");
    const signInEmail = document.getElementById("loginEmail") || document.getElementById("auth-signin-email");
    const signInPw = document.getElementById("loginPassword") || document.getElementById("passwordInput") || document.getElementById("auth-signin-password");
    const createName = document.getElementById("auth-create-name");
    const createEmail = document.getElementById("auth-create-email");
    const createPw = document.getElementById("auth-create-password");
    /* Admin Access tab (present on index.html; absent on other pages — guarded) */
    const adminForm = document.getElementById("auth-admin-form");
    const adminEmail = document.getElementById("admin-access-email");
    const adminPw = document.getElementById("admin-access-password");

    /* Force-clear login fields — global, used on load and back-arrow exit */
    window.clearLoginInputs = () => {
      const emailField = document.getElementById("loginEmail");
      const passwordField = document.getElementById("loginPassword");
      if (emailField) emailField.value = "";
      if (passwordField) passwordField.value = "";
      const adminEmailField = document.getElementById("admin-access-email");
      const adminPasswordField = document.getElementById("admin-access-password");
      if (adminEmailField) adminEmailField.value = "";
      if (adminPasswordField) adminPasswordField.value = "";
    };

    if (document.readyState === "loading") {
      window.addEventListener("DOMContentLoaded", window.clearLoginInputs);
    } else {
      window.clearLoginInputs();
    }

    const readStoredUser = () => {
      try { return JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) || "null"); }
      catch { return null; }
    };
    let currentUser = readStoredUser();

    /* Single authority for "is this browser showing the storefront as an
       admin?". Kept in localStorage (not sessionStorage) so it survives the
       VIEW STORE / Back to Dashboard hand-off between tabs. */
    const isAdminPreviewActive = () => {
      try { return localStorage.getItem(ADMIN_PREVIEW_KEY) === "true"; }
      catch { return false; }
    };

    const firstNameOf = (n) => String(n || "Guest").trim().split(/\s+/)[0] || "Friend";
    const initialsOf = (n) => String(n || "?").trim().split(/\s+/).map((w) => w.charAt(0)).slice(0, 2).join("").toUpperCase();
    const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    /* JWT decode helper for Google credential tokens */
    const decodeJwt = (token) => {
      try {
        const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
        const json = decodeURIComponent(Array.prototype.map.call(atob(b64), (c) =>
          "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2)
        ).join(""));
        return JSON.parse(json);
      } catch { return {}; }
    };

    /* Modal open / close */
    const openAuthModal = (panel = "signin") => {
      if (!authModal) return;
      /* Wipe every field and reset the forms BEFORE the modal is shown so the
         inputs are always empty on open, no matter how it was last closed. */
      resetAuthModal();
      authTabs.forEach((tab) => {
        const p = document.getElementById("auth-panel-" + tab.dataset.authPanel);
        const active = tab.dataset.authPanel === panel;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", String(active));
        if (p) { p.hidden = !active; p.classList.toggle("is-active", active); }
      });
      authModal.hidden = false;
      authModal.style.display = "";
      authModal.removeAttribute("aria-hidden");
      requestAnimationFrame(() => authModal.classList.add("is-open"));
      document.body.style.overflow = "hidden";
    };

    const closeAuthModal = () => {
      if (!authModal) return;
      resetAuthModal();
      authModal.classList.remove("is-open");
      authModal.setAttribute("aria-hidden", "true");
      document.body.style.overflow = "";
      setTimeout(() => { authModal.hidden = true; }, 280);
    };

    /* Single place that clears every trace of an admin session from the
       storefront, shared by the storefront Sign Out and the storefront
       belt-and-braces cleanup below. */
    const removeAdminPreviewUi = () => {
      try { localStorage.removeItem(ADMIN_PREVIEW_KEY); } catch {}
      try {
        if (
          window.LureiBackend &&
          typeof window.LureiBackend.clearSession === "function"
        ) {
          window.LureiBackend.clearSession();
        }
      } catch {}
      try {
        sessionStorage.removeItem("adminLoggedIn");
        sessionStorage.removeItem("lurei_gas_admin_session");
        sessionStorage.removeItem("lurei_admin_token");
      } catch {}
      /* grantAdminSession() stores the Administrator placeholder as the
         profile, so it has to go too or a stale name would be rebuilt. */
      try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch {}
      currentUser = null;
      /* No edit UI may survive a sign-out, on any page. */
      document.body.classList.remove("lurei-edit-mode");
      document.querySelectorAll(".lurei-edit-bar, .lurei-add-fab").forEach(function (el) {
        el.remove();
      });
    };

    /* Belt-and-braces: the editor refuses to mount on the homepage, but a flag
       left over from an earlier session must never leave the black bar or
       body padding behind on a customer-facing page. */
    if (window.LureiCatalogue && window.LureiCatalogue.isStorefrontPreviewPage()) {
      document.body.classList.remove("lurei-edit-mode");
      document.querySelectorAll(".lurei-edit-bar, .lurei-add-fab").forEach(function (el) {
        el.remove();
      });
    }

    /* Profile badge + dropdown */
    const patchProfile = () => {
      if (!navProfileBtn) return;
      const old = navProfileBtn.querySelector(".nav-profile__badge");
      if (old) old.remove();
      const oldMenu = navProfileBtn.querySelector(".nav-profile__menu");
      if (oldMenu) oldMenu.remove();

      /* Admin preview takes the badge over with a champagne "A", so an admin
         browsing the storefront is never mistaken for a shopper. Rendered
         from scratch on every patch, so the badge follows sign-in and
         sign-out with no separate state to keep in sync. */
      if (isAdminPreviewActive()) {
        const badge = document.createElement("span");
        badge.className = "nav-profile__badge nav-profile__badge--admin";
        badge.textContent = "A";
        badge.title = "Administrator — storefront preview";
        badge.setAttribute("aria-hidden", "true");
        navProfileBtn.appendChild(badge);
        navProfileBtn.setAttribute("aria-label", "Administrator — account menu");
      } else if (currentUser) {
        const badge = document.createElement("span");
        badge.className = "nav-profile__badge";
        badge.textContent = initialsOf(currentUser.name);
        badge.title = "Hi, " + currentUser.name;
        badge.setAttribute("aria-hidden", "true");
        navProfileBtn.appendChild(badge);
        navProfileBtn.setAttribute("aria-label", "Hi, " + firstNameOf(currentUser.name) + " — account menu");
      } else {
        navProfileBtn.setAttribute("aria-label", "Your account");
      }
    };

    /* Successful auth handler (Google or email) */
    const handleAuthenticated = (user) => {
      currentUser = { name: user.name, email: user.email, photo: user.photo || "" };
      try { localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(currentUser)); } catch {}
      patchProfile();
      closeAuthModal();
      showLureiToast("Welcome to LUREÍ, " + firstNameOf(currentUser.name) + "!");
    };

    /* Sign-out — also drops any admin session so dashboard guard re-locks */
    const handleSignOut = () => {
      currentUser = null;
      try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch {}
      try { localStorage.removeItem(ADMIN_PREVIEW_KEY); } catch {}
      try {
        if (
          window.LureiBackend &&
          typeof window.LureiBackend.clearSession === "function"
        ) {
          window.LureiBackend.clearSession();
        }
      } catch {}
      try {
        sessionStorage.removeItem("adminLoggedIn");
        sessionStorage.removeItem("lurei_gas_admin_session");
        sessionStorage.removeItem("lurei_admin_token");
      } catch {}
      patchProfile();
      const m = navProfileBtn ? navProfileBtn.querySelector(".nav-profile__menu") : null;
      if (m) m.remove();
      showLureiToast("You have been signed out.");
    };

    /* Admin sign-out — drops the admin preview flag and every dashboard
       guard key, then reloads so index.html renders the standard customer
       view. Reloading (rather than patching in place) guarantees no stale
       admin badge or Administrator card survives the reset, and re-runs the
       same load path a normal visitor gets. */
    const handleAdminSignOut = () => {
      removeAdminPreviewUi();
      window.location.reload();
    };

    /* Customer email/password accounts have no live backend endpoint. They
       fail closed with an explicit message instead of fabricating a local
       session. Admin routing lives exclusively under the Admin Access tab. */
    const CUSTOMER_AUTH_UNAVAILABLE_MESSAGE =
      "Customer email accounts are not available yet. Please continue as a guest.";

    /* Raises the storefront preview UI ONLY when the backend already holds a
       server-validated admin token/session. It never fabricates auth flags. */
    const grantAdminSession = (email) => {
      const backend = window.LureiBackend;
      if (!backend || typeof backend.getSession !== "function" || typeof backend.getToken !== "function") {
        return false;
      }
      const token = backend.getToken();
      const session = token ? backend.getSession() : null;
      if (!token || !session) return false;
      const adminEmail = String((session && session.email) || email || "").trim();
      try {
        sessionStorage.setItem("adminLoggedIn", "true");
        sessionStorage.setItem(
          "lurei_gas_admin_session",
          JSON.stringify({ role: "admin", email: adminEmail })
        );
        localStorage.setItem(ADMIN_PREVIEW_KEY, "true");
        const adminUser = { name: "Administrator", email: adminEmail, photo: "", role: "admin" };
        localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(adminUser));
        currentUser = adminUser;
      } catch {}
      patchProfile();
      return true;
    };

    /* Tab switching */
    authTabs.forEach((tab) => {
      tab.addEventListener("click", () => openAuthModal(tab.dataset.authPanel));
    });

    /* Close handlers */
    if (authClose) authClose.addEventListener("click", () => { resetAuthModal(); closeAuthModal(); });
    if (authGuest) authGuest.addEventListener("click", () => { resetAuthModal(); closeAuthModal(); });
    /* Backdrop click (directly on the scrim, outside the card) resets every
       field and closes the modal. Clicks inside the card — tabs, inputs,
       Google button — bubble here but are ignored, so nothing else changes. */
    if (authModal) {
      authModal.addEventListener("click", (e) => {
        const onScrim = e.target === authModal ||
          (e.target.classList && e.target.classList.contains("auth-modal__wrap"));
        if (onScrim) { resetAuthModal(); closeAuthModal(); }
      });
    }
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAuthModal(); });

    /* Back arrow exit button (#modalBackBtn) — clears fields and closes the auth modal */
    const modalBackBtn = document.getElementById("modalBackBtn");
    if (modalBackBtn) modalBackBtn.addEventListener("click", () => {
      window.clearLoginInputs();
      if (authModal) authModal.style.display = "none";
      closeAuthModal();
    });

    /* Show/Hide password eye toggle (#togglePasswordBtn / #eyeSvg / #passwordInput) */
    const togglePasswordBtn = document.getElementById("togglePasswordBtn");
    const eyeSvg = document.getElementById("eyeSvg");
    if (togglePasswordBtn && eyeSvg) {
      togglePasswordBtn.addEventListener("click", () => {
        if (!signInPw) return;
        const show = signInPw.type === "password";
        signInPw.type = show ? "text" : "password";
        eyeSvg.style.color = show ? "#C5A059" : "#888275";
        togglePasswordBtn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      });
    }

    /* Reset auth form inputs whenever the modal exits or closes */
    const resetAuthModal = () => {
      if (signInEmail) signInEmail.value = "";
      if (signInPw) {
        signInPw.value = "";
        signInPw.type = "password";
      }
      if (adminEmail) adminEmail.value = "";
      if (adminPw) adminPw.value = "";
      if (signInForm) signInForm.reset();
      if (createForm) createForm.reset();
      if (adminForm) adminForm.reset();
      if (togglePasswordBtn) togglePasswordBtn.setAttribute("aria-label", "Show password");
      if (eyeSvg) eyeSvg.style.color = "#888275";
    };

    /* Customer Login form — standard shopper session, modal closes */
    if (signInForm) {
      signInForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const email = signInEmail ? signInEmail.value.trim() : "";
        const pw = signInPw ? signInPw.value : "";
        if (!email) return showLureiToast("Please enter your email.", "error");
        if (!pw) return showLureiToast("Please enter your password.", "error");
        return showLureiToast(CUSTOMER_AUTH_UNAVAILABLE_MESSAGE, "error");
      });
    }

    /* Admin Access form — authenticates against the Apps Script signIn action.
       No credentials live in client code: the server verifies the operator
       login and returns the runtime admin token, which the storefront only
       stores after success. Failure leaves the shopper view untouched. */
    if (adminForm) {
      let adminSignInBusy = false;
      adminForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (adminSignInBusy) return;
        const email = adminEmail ? adminEmail.value.trim() : "";
        const pw = adminPw ? adminPw.value : "";
        if (!email || !pw) {
          return showLureiToast("Please enter your admin email and password.", "error");
        }
        const backend = window.LureiBackend;
        if (!backend || typeof backend.signIn !== "function") {
          return showLureiToast("Admin sign-in is unavailable.", "error");
        }
        const submitBtn = adminForm.querySelector('button[type="submit"]');
        const originalBtnHTML = submitBtn ? submitBtn.innerHTML : "";
        adminSignInBusy = true;
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.setAttribute("aria-busy", "true");
          submitBtn.textContent = "AUTHENTICATING...";
        }
        try {
          const result = await backend.signIn(email, pw);
          const token =
            (result && result.token) ||
            (result && result.session && result.session.token) ||
            (typeof backend.getToken === "function" ? backend.getToken() : "");
          if (!token) {
            throw makeCodedError("Admin sign-in did not return a server token.", "AUTH");
          }
          try {
            sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, token);
            sessionStorage.setItem("adminLoggedIn", "true");
          } catch {}
          if (!grantAdminSession((result && result.email) || email)) {
            throw makeCodedError("Admin session could not be established.", "STORAGE");
          }
          closeAuthModal();
          window.location.href = "admin-dashboard.html";
        } catch (error) {
          try {
            if (typeof backend.clearSession === "function") backend.clearSession();
          } catch {}
          const message =
            typeof backend.describeAuthError === "function"
              ? backend.describeAuthError(error)
              : authErrorMessage(error);
          showLureiToast(message || "Invalid Admin Email or Password.", "error");
        } finally {
          adminSignInBusy = false;
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.removeAttribute("aria-busy");
            submitBtn.innerHTML = originalBtnHTML;
          }
        }
      });
    }

    /* Create-account form */
    if (createForm) {
      createForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = createName ? createName.value.trim() : "";
        const email = createEmail ? createEmail.value.trim() : "";
        const pw = createPw ? createPw.value : "";
        if (!name) return showLureiToast("Please enter your full name.", "error");
        if (!email) return showLureiToast("Please enter your email.", "error");
        if (!pw || pw.length < 6) return showLureiToast("Password must be at least 6 characters.", "error");
        return showLureiToast(
          "Customer account creation is not available yet. Please continue as a guest.",
          "error"
        );
      });
    }

    /* Profile icon click — open modal or toggle dropdown */
    if (navProfileBtn) {
      navProfileBtn.addEventListener("click", (e) => {
        /* Ignore clicks on the dropdown itself */
        if (e.target.closest && e.target.closest(".nav-profile__menu")) return;

        /* Admin preview opens the Administrator card even when no shopper
           profile exists, so the way back to the dashboard is always
           reachable from the storefront. */
        if (currentUser || isAdminPreviewActive()) {
          const existing = navProfileBtn.querySelector(".nav-profile__menu");
          if (existing) { existing.remove(); return; }

          const menu = document.createElement("div");
          menu.className = "nav-profile__menu";

          if (isAdminPreviewActive()) {
            menu.innerHTML =
              '<p class="nav-profile__menu-name">Administrator</p>' +
              '<p class="nav-profile__menu-role">Storefront preview</p>' +
              (currentUser ? '<p class="nav-profile__menu-email">' + escapeHtml(currentUser.email) + "</p>" : "") +
              '<div class="nav-profile__actions">' +
                '<button type="button" class="nav-profile__dashboard" id="nav-dashboard">Back to Dashboard</button>' +
                '<button type="button" class="nav-profile__signout" id="nav-admin-signout">Sign Out</button>' +
              "</div>";
            navProfileBtn.appendChild(menu);

            menu.querySelector("#nav-dashboard").addEventListener("click", (ev) => {
              ev.stopPropagation();
              /* Straight navigation — the admin session is deliberately left
                 intact so the dashboard guard still admits the navigation. */
              window.location.href = "admin-dashboard.html";
            });

            menu.querySelector("#nav-admin-signout").addEventListener("click", (ev) => {
              ev.stopPropagation();
              handleAdminSignOut();
            });
          } else {
            menu.innerHTML =
              '<p class="nav-profile__menu-name">' + escapeHtml(currentUser.name) + "</p>" +
              '<p class="nav-profile__menu-email">' + escapeHtml(currentUser.email) + "</p>" +
              '<button type="button" class="nav-profile__signout" id="nav-signout">Sign Out</button>';
            navProfileBtn.appendChild(menu);

            const so = menu.querySelector("#nav-signout");
            if (so) so.addEventListener("click", (ev) => { ev.stopPropagation(); handleSignOut(); });
          }

          const closeDropdown = (ev) => {
            if (!navProfileBtn.contains(ev.target)) { menu.remove(); document.removeEventListener("click", closeDropdown); }
          };
          setTimeout(() => document.addEventListener("click", closeDropdown), 0);
        } else {
          openAuthModal("signin");
        }
      });
    }

    /* Google Identity Services — delayed init (SDK loads async) */
    const initGoogleAuth = () => {
      if (!GOOGLE_CLIENT_ID) return;
      let tries = 0;
      const attempt = () => {
        if (window.google && window.google.accounts && window.google.accounts.id) {
          window.google.accounts.id.initialize({
            client_id: GOOGLE_CLIENT_ID,
            auto_select: false,
            cancel_on_tap_outside: true,
            callback: (resp) => {
              if (!resp || !resp.credential) return;
              const p = decodeJwt(resp.credential);
              handleAuthenticated({
                name: p.name || p.given_name || "Guest",
                email: p.email || "",
                photo: p.picture || "",
              });
            },
          });

          const wrap = document.getElementById("g_id_signin_wrap");
          if (wrap) {
            window.google.accounts.id.renderButton(wrap, {
              type: "standard",
              theme: "filled_black",
              size: "large",
              shape: "pill",
              text: "continue_with",
              logo_alignment: "left",
              width: wrap.offsetWidth || 300,
            });
          }

          /* Auto-prompt One-Tap once per session if not logged in */
          /* Admin preview counts as "in", so the One-Tap sheet never interrupts an
             admin browsing the storefront in preview mode. */
          if (!currentUser && !isAdminPreviewActive() && !sessionStorage.getItem("lurei_onetap_seen")) {
            window.google.accounts.id.prompt((moment) => {
              sessionStorage.setItem("lurei_onetap_seen", "1");
              if (moment && (moment.isNotDisplayed() || moment.isSkippedMoment() || moment.isDismissedMoment())) {
                sessionStorage.setItem("lurei_onetap_seen", "1");
              }
            });
          }
        } else if (tries < 40) {
          tries++;
          setTimeout(attempt, 250);
        }
      };
      attempt();
    };

    /* Restore profile badge on load + init Google GIS */
    patchProfile();
    initGoogleAuth();

    /* ------------------------------------------------------------------ *
     * 10c. Login / Signup page — runs only on login.html (.login-page)
     * ------------------------------------------------------------------ */
    if (document.querySelector(".login-page")) {
      const loginTabs = Array.from(document.querySelectorAll(".login-tab"));
      const loginSigninForm = document.getElementById("login-signin-form");
      const loginCreateForm = document.getElementById("login-create-form");
      const loginSigninSubmit = document.getElementById("login-signin-submit");
      const loginCreateSubmit = document.getElementById("login-create-submit");
      const loginFootText = document.getElementById("login-foot-text");
      const loginForgot = document.getElementById("login-forgot");
      const rememberMe = document.getElementById("login-remember");
      const getValue = (id) => {
        const el = document.getElementById(id);
        return el ? el.value.trim() : "";
      };

      /* Top-left back arrow exit button — leave login and return to the shop */
      const modalBackBtn = document.getElementById("modalBackBtn");
      if (modalBackBtn) {
        modalBackBtn.addEventListener("click", () => {
          window.location.href = "index.html";
        });
      }

      /* Outside-click close is disabled: login.html has no modal overlay, so
         the card is never dismissed by backdrop clicks. */

      /* Smooth toggle between Sign In / Create Account panels */
      const loginIndicator = document.querySelector(".login-toggle__indicator");
      loginTabs.forEach((tab) => {
        tab.addEventListener("click", () => {
          loginTabs.forEach((t) => {
            const panel = document.getElementById("login-panel-" + t.dataset.loginPanel);
            const active = t === tab;
            t.classList.toggle("is-active", active);
            t.setAttribute("aria-selected", String(active));
            if (panel) {
              panel.hidden = !active;
              panel.classList.toggle("is-active", active);
            }
          });
          if (loginIndicator) {
            loginIndicator.style.transform = tab.dataset.loginPanel === "create" ? "translateX(100%)" : "translateX(0)";
          }
          const isCreate = tab.dataset.loginPanel === "create";
          if (loginSigninSubmit) loginSigninSubmit.textContent = isCreate ? "Join the Circle" : "Enter the Circle";
          if (loginCreateSubmit) loginCreateSubmit.textContent = isCreate ? "Join the Circle" : "Enter the Circle";
          if (loginFootText) {
            loginFootText.textContent = isCreate
              ? "By joining, you accept our privacy policy. Welcome to the Circle."
              : "Already a member? Sign in to unlock private previews.";
          }
        });
      });

      /* Password eye toggles — swap input type and eye/slash icon state */
      document.querySelectorAll(".login-eye").forEach((eye) => {
        eye.addEventListener("click", () => {
          const input = document.getElementById(eye.dataset.eyeFor);
          if (!input) return;
          const show = input.type === "password";
          input.type = show ? "text" : "password";
          eye.setAttribute("aria-label", show ? "Hide password" : "Show password");
          eye.classList.toggle("is-visible", show);
          const eyeIcon = eye.querySelector(".login-eye__icon.is-eye");
          const slashIcon = eye.querySelector(".login-eye__icon.is-eye-slash");
          if (eyeIcon) eyeIcon.classList.toggle("is-active", !show);
          if (slashIcon) slashIcon.classList.toggle("is-active", show);
        });
      });

      /* Forced Show/Hide password toggle — inline eye icon (#togglePassword / #eyeIcon) */
      const togglePassword = document.getElementById("togglePassword");
      const eyeIconEl = document.getElementById("eyeIcon");
      if (togglePassword && eyeIconEl) {
        togglePassword.addEventListener("click", () => {
          const input = document.getElementById("password");
          if (!input) return;
          const show = input.type === "password";
          input.type = show ? "text" : "password";
          eyeIconEl.style.color = show ? "#C5A059" : "#888275";
          togglePassword.setAttribute("aria-label", show ? "Hide password" : "Show password");
        });
      }

      /* Prefill remembered email */
      try {
        const savedEmail = localStorage.getItem("lurei_remember_email");
        if (savedEmail) {
          const emailInput = document.getElementById("login-email");
          if (emailInput) emailInput.value = savedEmail;
          if (rememberMe) rememberMe.checked = true;
        }
      } catch {}

      /* Sign In submit — no customer auth endpoint exists on the live
         backend, so fail closed instead of fabricating a local session. */
      if (loginSigninForm) {
        loginSigninForm.addEventListener("submit", (event) => {
          event.preventDefault();
          const email = getValue("login-email");
          const password = getValue("password");
          if (!email) return showLureiToast("Please enter your email address.", "error");
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return showLureiToast("Please enter a valid email address.", "error");
          if (!password) return showLureiToast("Please enter your password.", "error");
          showLureiToast(
            "Customer email sign-in is not available yet. Please continue as a guest.",
            "error"
          );
        });
      }

      /* Create Account submit — fail closed; nothing is stored locally. */
      if (loginCreateForm) {
        loginCreateForm.addEventListener("submit", (event) => {
          event.preventDefault();
          const name = getValue("create-name");
          const email = getValue("create-email");
          const password = getValue("create-password");
          if (!name) return showLureiToast("Please enter your full name.", "error");
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return showLureiToast("Please enter a valid email address.", "error");
          if (!password || password.length < 6) return showLureiToast("Password must be at least 6 characters.", "error");
          showLureiToast(
            "Customer account creation is not available yet. Please continue as a guest.",
            "error"
          );
        });
      }

      /* Forgot Password — no reset endpoint exists; fail closed honestly. */
      if (loginForgot) {
        loginForgot.addEventListener("click", (event) => {
          event.preventDefault();
          showLureiToast(
            "Password reset is not available because customer email accounts are not enabled.",
            "error"
          );
        });
      }
    }
  });

  /* ------------------------------------------------------------------ *
   * 11. Hero slideshow (2s crossfade loop)
   * ------------------------------------------------------------------ */
  const heroSlides = Array.from(document.querySelectorAll(".hero-slide"));
  if (heroSlides.length) {
    let heroSlideIndex = 0;
    heroSlides[0].classList.add("active");
    setInterval(() => {
      heroSlides[heroSlideIndex].classList.remove("active");
      heroSlideIndex = (heroSlideIndex + 1) % heroSlides.length;
      heroSlides[heroSlideIndex].classList.add("active");
    }, 2000);
  }

  /* ------------------------------------------------------------------ *
   * 12. FAQ accordion (expand / collapse)
   * ------------------------------------------------------------------ */
  Array.from(document.querySelectorAll(".lurei-faq-item")).forEach((item) => {
    const q = item.querySelector(".lurei-faq-item__q");
    const answer = item.querySelector(".lurei-faq-item__a");
    if (!q || !answer) return;

    q.addEventListener("click", () => {
      const isOpen = item.classList.toggle("is-open");
      q.setAttribute("aria-expanded", String(isOpen));
      answer.style.maxHeight = isOpen ? answer.scrollHeight + "px" : "0px";
    });
  });

  /* ------------------------------------------------------------------ *
   * 13. Perks scroll-pop animation (infinite loop while in view)
   * ------------------------------------------------------------------ */
  const perksSection = document.querySelector(".lurei-brand-perks-section");
  const perkCards = document.querySelectorAll(".perk-card");
  const hidePerkCards = () =>
    perkCards.forEach((card) => card.classList.remove("in-view"));

  let perkLoop = null;
  let perkTimers = [];

  const clearPerkTimers = () => {
    perkTimers.forEach((timer) => clearTimeout(timer));
    perkTimers = [];
  };

  const stopPerkLoop = () => {
    if (perkLoop) {
      clearInterval(perkLoop);
      perkLoop = null;
    }
    clearPerkTimers();
  };

  const runPerkLoop = () => {
    clearPerkTimers();
    hidePerkCards();

    const schedule = (index, delay) =>
      perkTimers.push(
        setTimeout(() => {
          if (perkCards[index]) perkCards[index].classList.add("in-view");
        }, delay)
      );

    schedule(0, 100);
    schedule(1, 1000);
    schedule(2, 1900);
    schedule(3, 2800);
    perkTimers.push(
      setTimeout(() => {
        hidePerkCards();
      }, 5500)
    );
  };

  if (perksSection && perkCards.length) {
    if ("IntersectionObserver" in window) {
      const perksObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              stopPerkLoop();
              runPerkLoop();
              perkLoop = setInterval(runPerkLoop, 6500);
            } else {
              stopPerkLoop();
              hidePerkCards();
            }
          });
        },
        { threshold: 0.2 }
      );
      perksObserver.observe(perksSection);
    } else {
      perkCards.forEach((card) => card.classList.add("in-view"));
    }
  }

  /* ------------------------------------------------------------------ *
   * 14. Newsletter stagger entrance (footer)
   * ------------------------------------------------------------------ */
  const newsletterCol = document.querySelector(".footer__col--newsletter");
  const newsletterEls = document.querySelectorAll(
    ".footer-newsletter-title, .footer-newsletter-sub, .footer-newsletter-input-wrap"
  );
  if (newsletterCol && newsletterEls.length) {
    if ("IntersectionObserver" in window) {
      const newsletterObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              newsletterEls.forEach((el) => el.classList.add("in-view"));
              newsletterObserver.unobserve(entry.target);
            }
          });
        },
        { threshold: 0.15 }
      );
      newsletterObserver.observe(newsletterCol);
    } else {
      newsletterEls.forEach((el) => el.classList.add("in-view"));
    }
  }

  /* ------------------------------------------------------------------ *
   * 14c. Gift Cards page — interactive card selection, live preview
   * ------------------------------------------------------------------ */
  const gcCards = Array.from(document.querySelectorAll(".gc-card"));
  const gcPreviewCard = document.querySelector("#gc-preview-card");
  const gcAmountEl = document.querySelector("#gc-amount");
  const gcRecipientEl = document.querySelector("#gc-recipient");
  const gcMessageEl = document.querySelector("#gc-message");
  const gcSenderInput = document.querySelector("#gc-sender");
  const gcNameInput = document.querySelector("#gc-name");
  const gcNoteInput = document.querySelector("#gc-note");
  const gcCustomField = document.querySelector("#gc-custom-amount-field");
  const gcCustomInput = document.querySelector("#gc-custom-amount");
  const gcForm = document.querySelector("#gc-form");
  const gcSuccess = document.querySelector("#gc-success");
  const gcDateWrap = document.querySelector("#gc-date-wrap");
  const gcDateInput = document.querySelector("#gc-date");
  const gcDeliveryRadios = Array.from(
    document.querySelectorAll('input[name="gc-delivery"]')
  );
  const gcPassRadios = Array.from(
    document.querySelectorAll('input[name="gc-pass"]')
  );

  if (gcCards.length && gcPreviewCard) {
    let gcAmount = 100;
    let gcCustom = false;

    const gcAmountDisplay = () =>
      gcCustom ? (toNumber(gcCustomInput.value) || 0) : gcAmount;

    const gcRefreshPreview = () => {
      const value = gcAmountDisplay();
      gcAmountEl.textContent = gcCustom && value === 0 ? "Custom Amount" : `AED ${value}`;
      if (gcRecipientEl) {
        gcRecipientEl.textContent =
          gcNameInput && gcNameInput.value.trim()
            ? gcNameInput.value.trim()
            : "Your Recipient";
      }
      if (gcMessageEl) {
        gcMessageEl.textContent =
          gcNoteInput && gcNoteInput.value.trim()
            ? gcNoteInput.value.trim()
            : "A spark of elegance, just for you.";
      }
    };

    const gcSelectCard = (card) => {
      gcCards.forEach((c) => {
        const active = c === card;
        c.classList.toggle("is-selected", active);
        c.setAttribute("aria-checked", String(active));
      });

      const isCustom = card.dataset.gcAmount === "custom";
      gcCustom = isCustom;
      if (!isCustom) {
        gcAmount = toNumber(card.dataset.gcAmount) || gcAmount;
        if (gcCustomField) gcCustomField.hidden = true;
      } else {
        if (gcCustomField) {
          gcCustomField.hidden = false;
          gcCustomInput.focus();
        }
      }

      /* Tier modifier to preview theme. Modifier names predate the metallic
         re-theme (champagne is the Ruby tier, sapphire the Emerald tier,
         rosegold the Gold tier), so the mapping is explicit rather than
         derived — and every past or legacy theme class is dropped first so
         two gradients can never stack. */
      const GC_PREVIEW_THEMES = {
        "gc-card--silver": "is-silver",
        "gc-card--champagne": "is-ruby",
        "gc-card--sapphire": "is-emerald",
        "gc-card--rosegold": "is-gold",
        "gc-card--onyx": "is-onyx",
      };
      const GC_PREVIEW_THEME_CLASSES = [
        "is-silver",
        "is-ruby",
        "is-emerald",
        "is-gold",
        "is-onyx",
        "is-sapphire",
        "is-rosegold",
        "is-champagne",
      ];
      const modifier = Array.from(card.classList).find(
        (cls) => /^gc-card--/.test(cls) && cls !== "gc-card--wide"
      );
      gcPreviewCard.classList.remove(...GC_PREVIEW_THEME_CLASSES);
      const theme = (modifier && GC_PREVIEW_THEMES[modifier]) || "";
      if (theme) gcPreviewCard.classList.add(theme);

      gcRefreshPreview();
    };

    gcCards.forEach((card) => {
      card.addEventListener("click", () => gcSelectCard(card));
    });

    /* Sync the preview with the pre-selected tier on load — otherwise the
       foil keeps its neutral base while a tier already shows selected. */
    const preselectedGcCard =
      gcCards.find((card) => card.classList.contains("is-selected")) || gcCards[0];
    if (preselectedGcCard) gcSelectCard(preselectedGcCard);

    if (gcCustomInput) {
      gcCustomInput.addEventListener("input", gcRefreshPreview);
    }

    if (gcNameInput) {
      gcNameInput.addEventListener("input", gcRefreshPreview);
    }

    if (gcNoteInput) {
      gcNoteInput.addEventListener("input", gcRefreshPreview);
    }

    if (gcDeliveryRadios.length && gcDateWrap) {
      gcDeliveryRadios.forEach((radio) => {
        radio.addEventListener("change", () => {
          const scheduling = radio.value === "schedule";
          gcDateWrap.hidden = !scheduling;
          /* Only demand a date while scheduling. A required control inside a
             hidden [hidden] wrapper is unfocusable, which makes reportValidity()
             fail silently — so this must stay in step with the wrapper. */
          if (gcDateInput) gcDateInput.required = scheduling;
        });
      });
    }

    if (gcPassRadios.length) {
      const gcSyncPassState = () => {
        gcPassRadios.forEach((radio) => {
          const option = radio.closest(".pay-option");
          if (option) option.classList.toggle("is-selected", radio.checked);
        });
      };
      gcPassRadios.forEach((radio) => {
        radio.addEventListener("change", gcSyncPassState);
      });
      gcSyncPassState();
    }

    /* Renders the native date picker value as "05 March 2026" for the DM. */
    const gcFormatDeliveryDate = (iso) => {
      if (!iso) return "";
      const parsed = new Date(`${iso}T00:00:00`);
      if (Number.isNaN(parsed.getTime())) return iso;
      return parsed.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "long",
        year: "numeric",
      });
    };

    if (gcForm) {
      gcForm.addEventListener("submit", (event) => {
        event.preventDefault();

        /* novalidate suppresses the automatic bubble, so run it by hand and
           bail before opening WhatsApp. Matches the checkout flow. */
        if (!gcForm.reportValidity()) return;

        const passRadio = gcPassRadios.find((radio) => radio.checked);
        const pass = passRadio ? passRadio.value : "";
        const sender = gcSenderInput ? gcSenderInput.value.trim() : "";
        const recipient = gcNameInput ? gcNameInput.value.trim() : "";
        const note = gcNoteInput ? gcNoteInput.value.trim() : "";
        const scheduling = gcDeliveryRadios.some(
          (radio) => radio.checked && radio.value === "schedule"
        );
        const deliveryDate = scheduling
          ? gcFormatDeliveryDate(gcDateInput && gcDateInput.value)
          : "Send Now";

        const waMessage = `Hello LUREÍ Team! 👋

I have selected a Luxury Gift Pass for my loved one:

• Selected Pass: ${pass}
• Purchased By: ${sender}
• Recipient Name: ${recipient}
• Scheduled Delivery Date: ${deliveryDate}
• Personal Gift Note: ${note || "No personal note added"}

Could you please share the exact benefits, items, and advantages that come under the ${pass} so we can finalize the delivery details?`;

        const waUrl = `https://wa.me/${CONFIG.CONTACT_WHATSAPP}?text=${encodeURIComponent(waMessage)}`;

        /* Opens in a new tab, so the storefront never navigates away or
           reloads — no layout or style state is lost. */
        window.open(waUrl, "_blank", "noopener,noreferrer");

        /* Left the form in place so returning from WhatsApp keeps the
           customer's details. */
        if (gcSuccess) {
          gcSuccess.hidden = false;
          gcSuccess.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    }

    gcRefreshPreview();
  }
})();