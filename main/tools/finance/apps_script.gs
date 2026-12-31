// Google Apps Script Web App backing the ESP32 self.finance.* MCP tools.
//
// Setup:
//   1. Prepare a Google Sheet with a "Transactions" tab using the 3-block side-by-side layout:
//      - Rows 1-3: Titles & summary KPIs
//          A1 = "CATEGORY Report", G1 = "TRANSACTION JOURNAL", T1 = "CATEGORY GUIDE | HOW TO CLASSIFY"
//          J2 = Current billing period label (e.g. "2026-12")
//          J3 = Current period net cash flow (K3 - L3)
//          K3 = Current period income, L3 = Current period expenses
//          P2 = Distinct period count
//          P3 (and I3) = All-time net cash flow (Q3 - R3)
//          Q3 = All-time income, R3 = All-time expenses
//      - Row 4: Headers for the 3 side-by-side blocks (with blank separators in cols F and S)
//          A-E (CATEGORY Report):
//            Category | TOTAL | AVG | <Previous period> | <Current period>
//          G-R (TRANSACTION JOURNAL):
//            ID | Date | Transaction Type | Description | Amount (VND) | Category | Subcategory
//            | Noted | Month | Year | Income | Expenses
//          T-Z (CATEGORY GUIDE | HOW TO CLASSIFY):
//            Category | Subcategory | Vietnamese Description | TOTAL | <Current period>
//            | <Previous period> | AVG
//      - Row 5+: Data rows for Category Report (A-E), Transaction Journal (G-R), and
//        Category Guide (T-Z).
//   2. Extensions > Apps Script, delete the sample code, paste this whole file in as Code.gs.
//   3. Change SHARED_SECRET below to a random string of your own.
//   4. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone.
//   5. Copy tools/service_config.example.h to tools/service_config.h (gitignored), then
//      put the resulting URL (ends in /exec) into kFinanceApiUrl there, and the same
//      SHARED_SECRET into kFinanceApiSecret.
//   6. Any time you edit this file, go to Deploy > Manage deployments > pencil icon > Version:
//      "New version" > Deploy -- saving in the editor alone does not update the live /exec URL.
//
// Notes:
//   - The billing period (25th -> 24th cycle) is defined by the sheet's Month column (O) and
//     period header cells (J2, D4/E4, X4/Y4); this script reads those directly.
//   - Amount (col K) is always stored as a positive number; direction is determined by
//     Transaction Type (col I): "Expenses", "Income", or "Transfers".
//   - Read APIs (get_categories, get_monthly_spending, list_transactions) are strictly read-only
//     and never insert or overwrite formulas in the sheet.
//   - add_transaction writes into the first empty row after the last transaction in cols G-H
//     (never sheet.appendRow) so pre-filled formulas in cols O-R and side tables in cols A-E
//     and T-Z are preserved.
//   - delete_transaction clears cols G-N (and any non-formula cells in O-R) instead of calling
//     sheet.deleteRow(), so Category Report (A-E) and Category Guide (T-Z) are never shifted.
//   - Transaction handles support "<id>#<row>" or "#<row>" disambiguation when rows in the sheet
//     have manually copy-pasted duplicate IDs or blank IDs.

var SHARED_SECRET = "CHANGE_ME";
var SHEET_NAME = "Transactions";
var MAX_LIST_LIMIT = 30;
var TOTAL_SHEET_COLS = 26;     // A..Z

// Row layout (1-based)
var HEADER_ROW = 4;
var DATA_START_ROW = 5;

// Block 1: CATEGORY Report columns A-E (1-based, rows 5+)
var REPORT_CAT_COL = 1;        // A: Category
var REPORT_TOTAL_COL = 2;      // B: TOTAL
var REPORT_AVG_COL = 3;        // C: AVG
var REPORT_PREV_COL = 4;       // D: Previous period (default; verified via row 4 headers)
var REPORT_CURRENT_COL = 5;    // E: Current period (default; verified via row 4 headers)

// Block 2: TRANSACTION JOURNAL columns G-R (1-based, rows 5+)
var COL_ID = 7;                // G: ID
var COL_DATE = 8;              // H: Date
var COL_TX_TYPE = 9;           // I: Transaction Type
var COL_DESCRIPTION = 10;      // J: Description
var COL_AMOUNT = 11;           // K: Amount (VND)
var COL_CATEGORY = 12;         // L: Category
var COL_SUBCATEGORY = 13;      // M: Subcategory
var COL_NOTED = 14;            // N: Noted
var COL_MONTH = 15;            // O: Month
var COL_YEAR = 16;             // P: Year
var COL_INCOME = 17;           // Q: Income
var COL_EXPENSES = 18;         // R: Expenses
var JOURNAL_INPUT_WIDTH = 8;   // Cols G..N
var JOURNAL_CALC_WIDTH = 4;    // Cols O..R
var JOURNAL_TOTAL_WIDTH = 12;  // Cols G..R

// Summary KPI cell coordinates (1-based)
var SUMMARY_CURRENT_PERIOD_ROW = 2;
var SUMMARY_CURRENT_PERIOD_COL = 10;   // J2
var SUMMARY_DISTINCT_PERIOD_ROW = 2;
var SUMMARY_DISTINCT_PERIOD_COL = 16;  // P2

var SUMMARY_CURRENT_NET_ROW = 3;
var SUMMARY_CURRENT_NET_COL = 10;      // J3 (= K3 - L3)
var SUMMARY_CURRENT_INCOME_ROW = 3;
var SUMMARY_CURRENT_INCOME_COL = 11;   // K3
var SUMMARY_CURRENT_EXPENSES_ROW = 3;
var SUMMARY_CURRENT_EXPENSES_COL = 12; // L3

var SUMMARY_TOTAL_NET_ALT_COL = 9;     // I3 (= Q3 - R3)
var SUMMARY_TOTAL_NET_ROW = 3;
var SUMMARY_TOTAL_NET_COL = 16;        // P3 (= Q3 - R3)
var SUMMARY_TOTAL_INCOME_ROW = 3;
var SUMMARY_TOTAL_INCOME_COL = 17;     // Q3
var SUMMARY_TOTAL_EXPENSES_ROW = 3;
var SUMMARY_TOTAL_EXPENSES_COL = 18;   // R3

// Block 3: CATEGORY GUIDE columns T-Z (1-based, rows 5+)
var GUIDE_CAT_COL = 20;        // T: Category
var GUIDE_SUBCAT_COL = 21;     // U: Subcategory
var GUIDE_DESC_COL = 22;       // V: Vietnamese Description
var GUIDE_TOTAL_COL = 23;      // W: TOTAL
var GUIDE_CURRENT_COL = 24;    // X: Current period (default; verified via row 4 headers)
var GUIDE_PREV_COL = 25;       // Y: Previous period (default; verified via row 4 headers)
var GUIDE_AVG_COL = 26;        // Z: AVG

var DEFAULT_CATEGORIES = [
  "Income",
  "Finance",
  "Living",
  "Travel",
  "Food",
  "Education",
  "Personal",
  "Family",
  "Social",
  "Shopping",
  "Other"
];

// Legacy category alias (Health was split into Personal & Shopping in the current guide).
var CATEGORY_ALIASES = {
  "health": "Personal"
};

// Spelling & legacy aliases so natural LLM subcategory names map cleanly onto live sheet names.
var SUBCATEGORY_ALIASES = {
  "subscription": "Subcription",
  "subscriptions": "Subcription",
  "subcription": "Subcription",
  "cosmetic": "Comestic, Beauty",
  "cosmetics": "Comestic, Beauty",
  "cosmetic, beauty": "Comestic, Beauty",
  "cosmetics, beauty": "Comestic, Beauty",
  "beauty": "Comestic, Beauty",
  "furniture & appliances": "Home & Living",
  "household supplies": "Home & Living",
  "home and living": "Home & Living",
  "vehicle fee": "Vehicle",
  "transit": "Vehicle",
  "transport": "Vehicle",
  "transportation": "Vehicle",
  "flights": "Travel Tour",
  "accommodation": "Travel Tour",
  "intercity travel": "Hometown",
  "convenience store": "Snacks",
  "snacks & desserts": "Snacks",
  "snack": "Snacks",
  "course": "Education",
  "courses": "Education",
  "coures": "Education",
  "workshops & seminars": "Education",
  "supplements": "Medical",
  "health insurance": "Personal Insurance",
  "insurance": "Personal Insurance",
  "fitness / gym membership": "Fitness",
  "gym": "Fitness",
  "shoes": "Clothing",
  "gadgets": "Electronics",
  "home decor": "Decoration",
  "plants & gardening": "Decoration",
  "aquarium": "Decoration",
  "property purchase": "Property",
  "donations and charity": "Donations & Charity",
  "bags and accessories": "Bags & Accessories"
};

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    if (body.token !== SHARED_SECRET) {
      return jsonResponse({ok: false, error: "invalid token"});
    }

    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
    if (!sheet) {
      return jsonResponse({ok: false, error: "sheet '" + SHEET_NAME + "' not found"});
    }

    switch (body.action) {
      case "add_transaction":
        return withWriteLock(function() { return addTransaction(sheet, body); });
      case "update_transaction":
        return withWriteLock(function() { return updateTransaction(sheet, body); });
      case "delete_transaction":
        return withWriteLock(function() { return deleteTransaction(sheet, body); });
      case "list_transactions":
        return listTransactions(sheet, body);
      case "get_categories":
        return getCategories(sheet);
      case "get_monthly_spending":
        return getMonthlySpending(sheet, body);
      default:
        return jsonResponse({ok: false, error: "unknown action: " + body.action});
    }
  } catch (err) {
    return jsonResponse({ok: false, error: String(err)});
  }
}

function withWriteLock(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// Normalizes a Month cell / period value (Date or string) to "YYYY-MM".
function periodLabelOf(value) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), "yyyy-MM");
  }
  var s = String(value === null || value === undefined ? "" : value).trim();
  if (/^\d{4}-\d{2}$/.test(s)) {
    return s;
  }
  return s;
}

function previousMonthOf(period) {
  if (!/^\d{4}-\d{2}$/.test(period)) {
    return "";
  }
  var year = parseInt(period.substring(0, 4), 10);
  var month = parseInt(period.substring(5, 7), 10) - 1;
  if (month === 0) {
    year -= 1;
    month = 12;
  }
  return String(year) + "-" + (month < 10 ? "0" + month : String(month));
}

function toNumber(val) {
  if (typeof val === "number") {
    return isNaN(val) ? 0 : val;
  }
  var s = String(val === null || val === undefined ? "" : val).replace(/,/g, "").trim();
  if (!s || s === "-") return 0;
  var n = Number(s);
  return isNaN(n) ? 0 : n;
}

// Reads standardized main categories dynamically from CATEGORY Report (column A, row 5+),
// falling back to CATEGORY GUIDE (column T, row 5+) and DEFAULT_CATEGORIES.
function extractAllowedCategoriesFromGrid(grid) {
  var categories = [];
  for (var r = DATA_START_ROW - 1; r < grid.length; r++) {
    var cat = String(grid[r][REPORT_CAT_COL - 1] || "").trim();
    if (!cat) {
      if (categories.length > 0) break;
      continue;
    }
    if (cat.toLowerCase() !== "category" && categories.indexOf(cat) === -1) {
      categories.push(cat);
    }
  }
  if (categories.length === 0) {
    for (var g = DATA_START_ROW - 1; g < grid.length; g++) {
      var gCat = String(grid[g][GUIDE_CAT_COL - 1] || "").trim();
      if (gCat && gCat.toLowerCase() !== "category" && categories.indexOf(gCat) === -1) {
        categories.push(gCat);
      }
    }
  }
  if (categories.length > 0) {
    var hasOther = false;
    for (var j = 0; j < categories.length; j++) {
      if (categories[j].toLowerCase() === "other") {
        hasOther = true;
        break;
      }
    }
    if (!hasOther) {
      categories.push("Other");
    }
    return categories;
  }
  return DEFAULT_CATEGORIES.slice();
}

// Reads Category Guide (columns T-V, row 5+) as [{category, subcategory, description}].
function extractCategoryGuideFromGrid(grid) {
  var guide = [];
  var emptyStreak = 0;
  for (var r = DATA_START_ROW - 1; r < grid.length; r++) {
    var cat = String(grid[r][GUIDE_CAT_COL - 1] || "").trim();
    var subcat = String(grid[r][GUIDE_SUBCAT_COL - 1] || "").trim();
    var desc = String(grid[r][GUIDE_DESC_COL - 1] || "").trim();
    if (!cat && !subcat) {
      emptyStreak++;
      if (guide.length > 0 && emptyStreak >= 3) break;
      continue;
    }
    emptyStreak = 0;
    if (cat.toLowerCase() === "category" && subcat.toLowerCase() === "subcategory") continue;
    guide.push({
      row: r + 1,
      category: cat,
      subcategory: subcat,
      description: desc
    });
  }
  return guide;
}

// Reads the top block (rows 1..maxMetaRow, cols A..Z) in a single RPC call for KPIs + reports.
function readMetadataGrid(sheet) {
  var lastRow = sheet.getLastRow();
  var readRows = Math.max(HEADER_ROW, Math.min(lastRow, 120));
  var grid = sheet.getRange(1, 1, readRows, TOTAL_SHEET_COLS).getValues();
  // Extend if Category Guide continues past row 120.
  if (lastRow > readRows) {
    var tailCat = String(grid[readRows - 1][GUIDE_CAT_COL - 1] || "").trim();
    var tailSub = String(grid[readRows - 1][GUIDE_SUBCAT_COL - 1] || "").trim();
    if (tailCat || tailSub) {
      grid = sheet.getRange(1, 1, lastRow, TOTAL_SHEET_COLS).getValues();
    }
  }
  return grid;
}

function getCategories(sheet) {
  var grid = readMetadataGrid(sheet);
  var guide = extractCategoryGuideFromGrid(grid).map(function(item) {
    return {
      category: item.category,
      subcategory: item.subcategory,
      description: item.description
    };
  });
  return jsonResponse({
    ok: true,
    categories: extractAllowedCategoriesFromGrid(grid),
    guide: guide
  });
}

// Resolves canonical Category (col L) and Subcategory (col M) using the live sheet lists.
// Because CATEGORY Report sums by col L and CATEGORY GUIDE sums by col M, any matched guide
// subcategory enforces its canonical parent category so the two side tables never diverge.
function normalizeCategoryAndSubcategory(sheet, categoryInput, subcategoryInput) {
  var grid = readMetadataGrid(sheet);
  var allowed = extractAllowedCategoriesFromGrid(grid);
  var guide = extractCategoryGuideFromGrid(grid);

  var catRaw = String(categoryInput || "").trim();
  if (catRaw && CATEGORY_ALIASES[catRaw.toLowerCase()]) {
    catRaw = CATEGORY_ALIASES[catRaw.toLowerCase()];
  }

  var subRaw = String(subcategoryInput || "").trim();
  if (subRaw && SUBCATEGORY_ALIASES[subRaw.toLowerCase()]) {
    subRaw = SUBCATEGORY_ALIASES[subRaw.toLowerCase()];
  }

  var resolvedCat = "";
  var resolvedSub = "";

  // 1. Match main category against col A.
  if (catRaw) {
    var catLower = catRaw.toLowerCase();
    for (var i = 0; i < allowed.length; i++) {
      if (allowed[i].toLowerCase() === catLower) {
        resolvedCat = allowed[i];
        break;
      }
    }
  }

  // 2. If category input didn't match a main category, check if caller passed a subcategory in `category`.
  if (!resolvedCat && catRaw && !subRaw) {
    var catAsSub = SUBCATEGORY_ALIASES[catRaw.toLowerCase()] || catRaw;
    var catAsSubLower = catAsSub.toLowerCase();
    for (var g0 = 0; g0 < guide.length; g0++) {
      if (guide[g0].subcategory.toLowerCase() === catAsSubLower) {
        resolvedCat = guide[g0].category;
        resolvedSub = guide[g0].subcategory;
        break;
      }
    }
  }

  // 3. Match subcategory against Category Guide (col U).
  if (subRaw && !resolvedSub) {
    var subLower = subRaw.toLowerCase();
    // Prefer exact (category, subcategory) pair first.
    if (resolvedCat) {
      for (var g1 = 0; g1 < guide.length; g1++) {
        if (guide[g1].category.toLowerCase() === resolvedCat.toLowerCase() &&
            guide[g1].subcategory.toLowerCase() === subLower) {
          resolvedSub = guide[g1].subcategory;
          break;
        }
      }
    }
    // Otherwise match subcategory globally in the guide and align parent category with the guide.
    if (!resolvedSub) {
      for (var g2 = 0; g2 < guide.length; g2++) {
        if (guide[g2].subcategory.toLowerCase() === subLower) {
          resolvedSub = guide[g2].subcategory;
          resolvedCat = guide[g2].category;
          break;
        }
      }
    }
    // Preserve custom subcategory string if not in the guide.
    if (!resolvedSub) {
      resolvedSub = subRaw;
    }
  }

  if (!resolvedCat) {
    resolvedCat = "Other";
  }

  return {
    category: resolvedCat,
    subcategory: resolvedSub
  };
}

// Normalizes Transaction Type to "Expenses", "Income", or "Transfers".
function normalizeTransactionType(txTypeInput, category, subcategory) {
  var raw = String(txTypeInput || "").trim().toLowerCase();
  if (raw === "income") return "Income";
  if (raw === "expenses" || raw === "expense") return "Expenses";
  if (raw === "transfers" || raw === "transfer") return "Transfers";

  var catLower = String(category || "").toLowerCase();
  var subLower = String(subcategory || "").toLowerCase();
  if (catLower === "income" ||
      subLower === "salary" ||
      subLower === "rental income" ||
      subLower === "loan received" ||
      subLower === "investment income" ||
      subLower === "other income") {
    return "Income";
  }
  return "Expenses";
}

function normalizeAmount(amount) {
  return Math.abs(Number(amount) || 0);
}

function generateTransactionId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 6);
}

// Parses a transaction handle:
//   "abc123"      -> {id: "abc123", row: 0}
//   "abc123#183"  -> {id: "abc123", row: 183}
//   "#185"        -> {id: "",       row: 185}
function parseTransactionHandle(handle) {
  var s = String(handle || "").trim();
  var hashIdx = s.lastIndexOf("#");
  if (hashIdx !== -1) {
    var rowPart = s.substring(hashIdx + 1);
    if (/^\d+$/.test(rowPart)) {
      return {
        id: s.substring(0, hashIdx).trim(),
        row: parseInt(rowPart, 10)
      };
    }
  }
  return {id: s, row: 0};
}

// Locates the target sheet row (1-based) in cols G-N for update/delete.
// If handle includes `#<row>`, checks that exact row first (verifying its ID matches).
// Otherwise searches from bottom to top so the most recent row wins if manually duplicated.
function findTransactionRowByHandle(journalData, rawHandle) {
  var parsed = parseTransactionHandle(rawHandle);
  if (!parsed.id && parsed.row < DATA_START_ROW) {
    return -1;
  }

  if (parsed.row >= DATA_START_ROW) {
    var idx = parsed.row - DATA_START_ROW;
    if (idx >= 0 && idx < journalData.length) {
      var rowId = String(journalData[idx][0] || "").trim();
      var hasDate = journalData[idx][1] !== "" && journalData[idx][1] !== null;
      if (parsed.id ? rowId === parsed.id : (!rowId && hasDate)) {
        return parsed.row;
      }
    }
    if (!parsed.id) {
      return -1;
    }
  }

  for (var i = journalData.length - 1; i >= 0; i--) {
    if (String(journalData[i][0] || "").trim() === parsed.id) {
      return DATA_START_ROW + i;
    }
  }
  return -1;
}

// Finds the next available row in the Transaction Journal (cols G-H, starting at row 5).
// Avoids sheet.appendRow() because cols O-R have pre-filled formulas and cols A-E / T-Z hold reports.
function findNextTransactionRow(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < DATA_START_ROW) {
    return DATA_START_ROW;
  }
  var ghValues = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, 2).getValues();
  var lastTxRow = DATA_START_ROW - 1;
  for (var i = 0; i < ghValues.length; i++) {
    var hasId = String(ghValues[i][0] || "").trim() !== "";
    var hasDate = ghValues[i][1] !== "" && ghValues[i][1] !== null;
    if (hasId || hasDate) {
      lastTxRow = DATA_START_ROW + i;
    }
  }
  return lastTxRow + 1;
}

// Ensures calculated columns O-R (Month, Year, Income, Expenses) on `row` are populated without
// overwriting any existing formulas. Copies formulas from `row - 1` when extending past pre-filled rows.
function syncCalculatedColumns(sheet, row, date, txType, amount) {
  var formulas = sheet.getRange(row, COL_MONTH, 1, JOURNAL_CALC_WIDTH).getFormulas()[0];
  var allHaveFormulas = true;
  for (var f = 0; f < JOURNAL_CALC_WIDTH; f++) {
    if (!formulas[f]) {
      allHaveFormulas = false;
      break;
    }
  }
  if (allHaveFormulas) {
    return;
  }

  var prevFormulas = row > DATA_START_ROW
      ? sheet.getRange(row - 1, COL_MONTH, 1, JOURNAL_CALC_WIDTH).getFormulas()[0]
      : ["", "", "", ""];

  var billingDate = new Date(date.getTime());
  if (billingDate.getDate() < 25) {
    billingDate.setDate(1);
    billingDate.setMonth(billingDate.getMonth() - 1);
  }
  var fallbackPeriod = Utilities.formatDate(billingDate, Session.getScriptTimeZone(), "yyyy-MM");

  var fallbacks = [
    fallbackPeriod,
    date.getFullYear(),
    txType === "Income" ? amount : 0,
    txType === "Expenses" ? amount : 0
  ];

  for (var offset = 0; offset < JOURNAL_CALC_WIDTH; offset++) {
    if (formulas[offset]) {
      continue;
    }
    var col = COL_MONTH + offset;
    if (row > DATA_START_ROW && prevFormulas[offset]) {
      sheet.getRange(row - 1, col).copyTo(
        sheet.getRange(row, col),
        SpreadsheetApp.CopyPasteType.PASTE_FORMULA,
        false
      );
    } else {
      sheet.getRange(row, col).setValue(fallbacks[offset]);
    }
  }
}

function parseLocalDate(raw) {
  var s = String(raw || "").trim();
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) {
    return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), 0, 0, 0, 0);
  }
  var d = new Date(s);
  if (!isNaN(d.getTime())) {
    d.setHours(0, 0, 0, 0);
    return d;
  }
  return null;
}

function addTransaction(sheet, body) {
  var id = generateTransactionId();
  var resolved = normalizeCategoryAndSubcategory(sheet, body.category, body.subcategory);
  var txType = normalizeTransactionType(body.transaction_type, resolved.category, resolved.subcategory);
  var amount = normalizeAmount(body.amount);
  var description = String(body.description !== undefined ? body.description : (body.note || "")).trim();
  var noted = String(body.noted || "").trim();

  var date = parseLocalDate(body.date) || new Date();
  date.setHours(0, 0, 0, 0);

  var targetRow = findNextTransactionRow(sheet);
  sheet.getRange(targetRow, COL_ID, 1, JOURNAL_INPUT_WIDTH).setValues([[
    id,
    date,
    txType,
    description,
    amount,
    resolved.category,
    resolved.subcategory,
    noted
  ]]);
  sheet.getRange(targetRow, COL_DATE).setNumberFormat("yyyy-mm-dd");
  syncCalculatedColumns(sheet, targetRow, date, txType, amount);
  SpreadsheetApp.flush();

  var period = periodLabelOf(sheet.getRange(targetRow, COL_MONTH).getValue());

  return jsonResponse({
    ok: true,
    id: String(id),
    row: targetRow,
    date: isoDateOf(date),
    period: period,
    transaction_type: txType,
    description: description,
    amount: amount,
    category: resolved.category,
    subcategory: resolved.subcategory,
    noted: noted
  });
}

function updateTransaction(sheet, body) {
  var rawHandle = String(body.id || "").trim();
  if (!rawHandle) {
    return jsonResponse({ok: false, error: "missing id"});
  }
  var lastRow = sheet.getLastRow();
  if (lastRow < DATA_START_ROW) {
    return jsonResponse({ok: false, error: "transaction not found: " + rawHandle});
  }

  var data = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, JOURNAL_INPUT_WIDTH).getValues();
  var row = findTransactionRowByHandle(data, rawHandle);
  if (row < DATA_START_ROW) {
    return jsonResponse({ok: false, error: "transaction not found: " + rawHandle});
  }

  var existing = data[row - DATA_START_ROW];
  var cellId = String(existing[0] || "").trim() || generateTransactionId();

  var date = existing[1] instanceof Date ? new Date(existing[1].getTime()) : new Date();
  if (body.date !== undefined && String(body.date).trim() !== "") {
    var parsedDate = parseLocalDate(body.date);
    if (parsedDate) {
      date = parsedDate;
    }
  }

  var hasNewCat = body.category !== undefined && String(body.category).trim() !== "";
  var hasNewSub = body.subcategory !== undefined && String(body.subcategory).trim() !== "";
  var resolved;
  if (hasNewCat || hasNewSub) {
    var catInput = hasNewCat ? body.category : (hasNewSub ? "" : existing[5]);
    var subInput = hasNewSub ? body.subcategory : (hasNewCat ? "" : existing[6]);
    resolved = normalizeCategoryAndSubcategory(sheet, catInput, subInput);
  } else {
    resolved = {
      category: String(existing[5] || "").trim() || "Other",
      subcategory: String(existing[6] || "").trim()
    };
  }

  var hasNewTxType = body.transaction_type !== undefined && String(body.transaction_type).trim() !== "";
  var txType = hasNewTxType
      ? normalizeTransactionType(body.transaction_type, resolved.category, resolved.subcategory)
      : normalizeTransactionType(existing[2], resolved.category, resolved.subcategory);

  var hasNewAmount = body.amount !== undefined && body.amount !== null && Number(body.amount) >= 0;
  var amount = hasNewAmount ? normalizeAmount(body.amount) : normalizeAmount(existing[4]);

  var description = (body.description !== undefined && String(body.description).trim() !== "")
      ? String(body.description).trim()
      : ((body.note !== undefined && String(body.note).trim() !== "")
          ? String(body.note).trim()
          : String(existing[3] || "").trim());

  var noted = (body.noted !== undefined && String(body.noted).trim() !== "")
      ? String(body.noted).trim()
      : String(existing[7] || "").trim();

  sheet.getRange(row, COL_ID, 1, JOURNAL_INPUT_WIDTH).setValues([[
    cellId,
    date,
    txType,
    description,
    amount,
    resolved.category,
    resolved.subcategory,
    noted
  ]]);
  sheet.getRange(row, COL_DATE).setNumberFormat("yyyy-mm-dd");
  syncCalculatedColumns(sheet, row, date, txType, amount);
  SpreadsheetApp.flush();

  var period = periodLabelOf(sheet.getRange(row, COL_MONTH).getValue());

  return jsonResponse({
    ok: true,
    id: cellId,
    row: row,
    date: isoDateOf(date),
    period: period,
    transaction_type: txType,
    description: description,
    amount: amount,
    category: resolved.category,
    subcategory: resolved.subcategory,
    noted: noted
  });
}

function deleteTransaction(sheet, body) {
  var rawHandle = String(body.id || "").trim();
  if (!rawHandle) {
    return jsonResponse({ok: false, error: "missing id"});
  }
  var lastRow = sheet.getLastRow();
  if (lastRow < DATA_START_ROW) {
    return jsonResponse({ok: false, error: "transaction not found: " + rawHandle});
  }

  var data = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, 2).getValues();
  var row = findTransactionRowByHandle(data, rawHandle);
  if (row < DATA_START_ROW) {
    return jsonResponse({ok: false, error: "transaction not found: " + rawHandle});
  }

  // Clear only journal input columns G-N (and non-formula cells in O-R) instead of
  // sheet.deleteRow(), so Category Report (A-E) and Category Guide (T-Z) stay intact.
  sheet.getRange(row, COL_ID, 1, JOURNAL_INPUT_WIDTH).clearContent();
  var formulas = sheet.getRange(row, COL_MONTH, 1, JOURNAL_CALC_WIDTH).getFormulas()[0];
  for (var c = 0; c < JOURNAL_CALC_WIDTH; c++) {
    if (!formulas[c]) {
      sheet.getRange(row, COL_MONTH + c).clearContent();
    }
  }
  return jsonResponse({ok: true, deleted: true, id: rawHandle, row: row});
}

// Resolves period keywords ("current"/"month", "previous"/"last_month", or explicit "YYYY-MM")
// using the sheet's live J2 and D4/Y4 period cells.
function resolveSheetPeriod(metaGrid, rawMonth) {
  var m = String(rawMonth || "").trim();
  if (!m) return "";

  var currentPeriod = periodLabelOf(metaGrid[SUMMARY_CURRENT_PERIOD_ROW - 1][SUMMARY_CURRENT_PERIOD_COL - 1]) ||
      periodLabelOf(metaGrid[HEADER_ROW - 1][REPORT_CURRENT_COL - 1]) ||
      periodLabelOf(metaGrid[HEADER_ROW - 1][GUIDE_CURRENT_COL - 1]);

  var prevHeaderD = periodLabelOf(metaGrid[HEADER_ROW - 1][REPORT_PREV_COL - 1]);
  var prevHeaderY = periodLabelOf(metaGrid[HEADER_ROW - 1][GUIDE_PREV_COL - 1]);
  var prevPeriod = (/^\d{4}-\d{2}$/.test(prevHeaderD) && prevHeaderD !== currentPeriod)
      ? prevHeaderD
      : ((/^\d{4}-\d{2}$/.test(prevHeaderY) && prevHeaderY !== currentPeriod)
          ? prevHeaderY
          : previousMonthOf(currentPeriod));

  var lower = m.toLowerCase();
  if (lower === "current" || lower === "month" || lower === "this_month") {
    return currentPeriod;
  }
  if (lower === "previous" || lower === "prev" || lower === "last_month") {
    return prevPeriod;
  }
  return m;
}

// `start`/`end` are "YYYY-MM-DD" strings forming a half-open range, or both empty for no date filter.
// `month` ("current", "previous", or "YYYY-MM") filters on the sheet's Month column (O).
// Also supports optional `category`, `subcategory`, `transaction_type`, and `query` (keyword search).
function listTransactions(sheet, body) {
  var start = String(body.start || "").trim();
  var end = String(body.end || "").trim();
  var filterCatRaw = String(body.category || "").trim();
  if (filterCatRaw && CATEGORY_ALIASES[filterCatRaw.toLowerCase()]) {
    filterCatRaw = CATEGORY_ALIASES[filterCatRaw.toLowerCase()];
  }
  var filterCategory = filterCatRaw.toLowerCase();

  var filterSubRaw = String(body.subcategory || "").trim();
  if (filterSubRaw && SUBCATEGORY_ALIASES[filterSubRaw.toLowerCase()]) {
    filterSubRaw = SUBCATEGORY_ALIASES[filterSubRaw.toLowerCase()];
  }
  var filterSubcategory = filterSubRaw.toLowerCase();

  var filterTxTypeRaw = String(body.transaction_type || "").trim();
  var filterTxType = "";
  if (filterTxTypeRaw) {
    filterTxType = normalizeTransactionType(filterTxTypeRaw, "", "").toLowerCase();
  }

  var filterQuery = String(body.query || "").trim().toLowerCase();
  var limit = Math.min(Math.max(parseInt(body.limit, 10) || 10, 1), MAX_LIST_LIMIT);

  var filterMonth = String(body.month || "").trim();
  if (filterMonth) {
    var metaGrid = sheet.getRange(1, 1, HEADER_ROW, TOTAL_SHEET_COLS).getValues();
    filterMonth = resolveSheetPeriod(metaGrid, filterMonth);
  }

  var lastRow = sheet.getLastRow();
  var rows = [];
  var idCounts = {};

  if (lastRow >= DATA_START_ROW) {
    // Read cols G..O (ID through Month, 9 columns) in one call.
    var width = COL_MONTH - COL_ID + 1;
    var data = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, width).getValues();

    for (var c = 0; c < data.length; c++) {
      var cid = String(data[c][0] || "").trim();
      if (cid) {
        idCounts[cid] = (idCounts[cid] || 0) + 1;
      }
    }

    for (var i = 0; i < data.length; i++) {
      var rawId = String(data[i][0] || "").trim();
      var date = data[i][1];
      if (!(date instanceof Date)) continue;

      var txType = String(data[i][2] || "").trim();
      var description = String(data[i][3] || "").trim();
      var amount = toNumber(data[i][4]);
      if (!rawId && !description && amount === 0) continue;

      var isoDate = isoDateOf(date);
      if (start && isoDate < start) continue;
      if (end && isoDate >= end) continue;

      var rowPeriod = periodLabelOf(data[i][COL_MONTH - COL_ID]);
      if (filterMonth && rowPeriod !== filterMonth) continue;

      var category = String(data[i][5] || "").trim();
      var subcategory = String(data[i][6] || "").trim();
      var noted = String(data[i][7] || "").trim();

      if (filterCategory && category.toLowerCase() !== filterCategory) continue;
      if (filterSubcategory && subcategory.toLowerCase() !== filterSubcategory) continue;
      if (filterTxType && txType.toLowerCase() !== filterTxType) continue;
      if (filterQuery) {
        var haystack = (description + " " + noted + " " + category + " " + subcategory).toLowerCase();
        if (haystack.indexOf(filterQuery) === -1) continue;
      }

      var sheetRow = DATA_START_ROW + i;
      var handle = !rawId
          ? ("#" + sheetRow)
          : (idCounts[rawId] > 1 ? (rawId + "#" + sheetRow) : rawId);

      rows.push({
        _row: sheetRow,
        id: handle,
        date: isoDate,
        period: rowPeriod,
        transaction_type: txType,
        description: description,
        amount: amount,
        category: category,
        subcategory: subcategory,
        noted: noted
      });
    }
  }

  var totalMatching = rows.length;
  var sumAmount = 0;
  for (var s = 0; s < rows.length; s++) {
    sumAmount += rows[s].amount;
  }

  // Most recent date first; break same-day ties by later sheet row first.
  rows.sort(function(a, b) {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return b._row - a._row;
  });

  var result = rows.slice(0, limit).map(function(r) {
    return {
      id: r.id,
      row: r._row,
      date: r.date,
      period: r.period,
      transaction_type: r.transaction_type,
      description: r.description,
      amount: r.amount,
      category: r.category,
      subcategory: r.subcategory,
      noted: r.noted
    };
  });

  return jsonResponse({
    ok: true,
    period: filterMonth,
    total_matching: totalMatching,
    sum_amount: sumAmount,
    transactions: result
  });
}

// Strictly read-only: reads summary KPIs (J2, P2, I3:R3), CATEGORY Report (A4:E), and
// CATEGORY GUIDE (T4:Z). Supports querying the current period (default), previous period
// ("last_month" / "previous"), or any explicit billing cycle "YYYY-MM".
function getMonthlySpending(sheet, body) {
  var grid = readMetadataGrid(sheet);

  var currentPeriod = periodLabelOf(grid[SUMMARY_CURRENT_PERIOD_ROW - 1][SUMMARY_CURRENT_PERIOD_COL - 1]) ||
      periodLabelOf(grid[HEADER_ROW - 1][REPORT_CURRENT_COL - 1]) ||
      periodLabelOf(grid[HEADER_ROW - 1][GUIDE_CURRENT_COL - 1]);

  // Detect current vs previous columns in CATEGORY Report (D4 vs E4) and CATEGORY GUIDE (X4 vs Y4).
  var repDLabel = periodLabelOf(grid[HEADER_ROW - 1][REPORT_PREV_COL - 1]);
  var repELabel = periodLabelOf(grid[HEADER_ROW - 1][REPORT_CURRENT_COL - 1]);
  var repCurCol = (repDLabel === currentPeriod && repELabel !== currentPeriod) ? REPORT_PREV_COL : REPORT_CURRENT_COL;
  var repPrevCol = (repCurCol === REPORT_CURRENT_COL) ? REPORT_PREV_COL : REPORT_CURRENT_COL;

  var guideXLabel = periodLabelOf(grid[HEADER_ROW - 1][GUIDE_CURRENT_COL - 1]);
  var guideYLabel = periodLabelOf(grid[HEADER_ROW - 1][GUIDE_PREV_COL - 1]);
  var guideCurCol = (guideYLabel === currentPeriod && guideXLabel !== currentPeriod) ? GUIDE_PREV_COL : GUIDE_CURRENT_COL;
  var guidePrevCol = (guideCurCol === GUIDE_CURRENT_COL) ? GUIDE_PREV_COL : GUIDE_CURRENT_COL;

  var prevHeaderLabel = periodLabelOf(grid[HEADER_ROW - 1][repPrevCol - 1]);
  var previousPeriod = (/^\d{4}-\d{2}$/.test(prevHeaderLabel) && prevHeaderLabel !== currentPeriod)
      ? prevHeaderLabel
      : previousMonthOf(currentPeriod);

  var distinctPeriods = toNumber(grid[SUMMARY_DISTINCT_PERIOD_ROW - 1][SUMMARY_DISTINCT_PERIOD_COL - 1]);
  var currentIncome = toNumber(grid[SUMMARY_CURRENT_INCOME_ROW - 1][SUMMARY_CURRENT_INCOME_COL - 1]);
  var currentExpenses = toNumber(grid[SUMMARY_CURRENT_EXPENSES_ROW - 1][SUMMARY_CURRENT_EXPENSES_COL - 1]);
  var currentNet = toNumber(grid[SUMMARY_CURRENT_NET_ROW - 1][SUMMARY_CURRENT_NET_COL - 1]);

  var totalIncome = toNumber(grid[SUMMARY_TOTAL_INCOME_ROW - 1][SUMMARY_TOTAL_INCOME_COL - 1]);
  var totalExpenses = toNumber(grid[SUMMARY_TOTAL_EXPENSES_ROW - 1][SUMMARY_TOTAL_EXPENSES_COL - 1]);
  var totalNet = toNumber(grid[SUMMARY_TOTAL_NET_ROW - 1][SUMMARY_TOTAL_NET_COL - 1]);
  if (totalNet === 0 && (totalIncome !== 0 || totalExpenses !== 0)) {
    totalNet = toNumber(grid[SUMMARY_TOTAL_NET_ROW - 1][SUMMARY_TOTAL_NET_ALT_COL - 1]);
  }

  var requestedPeriodRaw = String(body.period || "").trim();
  var targetPeriod = requestedPeriodRaw ? resolveSheetPeriod(grid, requestedPeriodRaw) : currentPeriod;
  if (!targetPeriod) {
    targetPeriod = currentPeriod;
  }
  var isCurrentPeriod = (targetPeriod === currentPeriod);
  var isPreviousPeriod = (targetPeriod === previousPeriod);

  // If caller asked for a non-current billing period (e.g. "last_month" or "2026-09"), aggregate
  // income/expenses and category/subcategory totals for that period directly from the Journal's
  // Month column (O), because summary cells K3:L3 only hold the current period.
  var periodIncome = currentIncome;
  var periodExpenses = currentExpenses;
  var periodNet = currentNet;
  var computedCatTotals = {};
  var computedSubTotals = {};

  if (!isCurrentPeriod) {
    periodIncome = 0;
    periodExpenses = 0;
    var lastRow = sheet.getLastRow();
    if (lastRow >= DATA_START_ROW) {
      var journal = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, JOURNAL_TOTAL_WIDTH).getValues();
      for (var j = 0; j < journal.length; j++) {
        var jDate = journal[j][COL_DATE - COL_ID];
        if (!(jDate instanceof Date)) continue;
        var jMonth = periodLabelOf(journal[j][COL_MONTH - COL_ID]);
        if (jMonth !== targetPeriod) continue;

        var jType = String(journal[j][COL_TX_TYPE - COL_ID] || "").trim();
        var jAmt = toNumber(journal[j][COL_AMOUNT - COL_ID]);
        var jCat = String(journal[j][COL_CATEGORY - COL_ID] || "").trim();
        var jSub = String(journal[j][COL_SUBCATEGORY - COL_ID] || "").trim();
        var jInc = toNumber(journal[j][COL_INCOME - COL_ID]);
        var jExp = toNumber(journal[j][COL_EXPENSES - COL_ID]);

        periodIncome += (jInc !== 0 || jType !== "Income") ? jInc : jAmt;
        periodExpenses += (jExp !== 0 || jType !== "Expenses") ? jExp : jAmt;

        if (jCat) {
          var ck = jCat.toLowerCase();
          computedCatTotals[ck] = (computedCatTotals[ck] || 0) + jAmt;
        }
        if (jSub) {
          var sk = jSub.toLowerCase();
          computedSubTotals[sk] = (computedSubTotals[sk] || 0) + jAmt;
        }
      }
    }
    periodNet = periodIncome - periodExpenses;
  }

  var rawCatInput = String(body.category || "").trim();
  if (rawCatInput && CATEGORY_ALIASES[rawCatInput.toLowerCase()]) {
    rawCatInput = CATEGORY_ALIASES[rawCatInput.toLowerCase()];
  }
  var targetCategory = rawCatInput.toLowerCase();

  var rawSubInput = String(body.subcategory || "").trim();
  var targetSubcategory = rawSubInput.toLowerCase();
  if (SUBCATEGORY_ALIASES[targetSubcategory]) {
    targetSubcategory = SUBCATEGORY_ALIASES[targetSubcategory].toLowerCase();
  }
  var targetCategoryAsSub = SUBCATEGORY_ALIASES[targetCategory]
      ? SUBCATEGORY_ALIASES[targetCategory].toLowerCase()
      : targetCategory;

  var categoryFound = false;
  var matchedCategory = "";
  var matchedSubcategory = "";
  var categoryAmount = 0;
  var categoryPrevAmount = 0;
  var categoryTotalAmount = 0;
  var categoryAvgAmount = 0;

  // Read CATEGORY Report (cols A-E, rows 5+).
  var categories = [];
  for (var r = DATA_START_ROW - 1; r < grid.length; r++) {
    var cat = String(grid[r][REPORT_CAT_COL - 1] || "").trim();
    if (!cat) {
      if (categories.length > 0) break;
      continue;
    }
    if (cat.toLowerCase() === "category") continue;

    var totalAmt = toNumber(grid[r][REPORT_TOTAL_COL - 1]);
    var avgAmt = toNumber(grid[r][REPORT_AVG_COL - 1]);
    var prevAmt = toNumber(grid[r][repPrevCol - 1]);
    var curAmt = toNumber(grid[r][repCurCol - 1]);
    var activeAmt = isCurrentPeriod
        ? curAmt
        : (isPreviousPeriod ? prevAmt : (computedCatTotals[cat.toLowerCase()] || 0));

    categories.push({
      category: cat,
      amount: activeAmt,
      current_amount: curAmt,
      prev_amount: prevAmt,
      total: totalAmt,
      avg: avgAmt
    });

    if (!targetSubcategory && targetCategory && cat.toLowerCase() === targetCategory) {
      categoryFound = true;
      matchedCategory = cat;
      categoryAmount = activeAmt;
      categoryPrevAmount = prevAmt;
      categoryTotalAmount = totalAmt;
      categoryAvgAmount = avgAmt;
    }
  }

  // Read CATEGORY GUIDE (cols T-Z, rows 5+) when category/subcategory details are requested.
  var subcategories = [];
  if (targetCategory || targetSubcategory) {
    var emptyStreak = 0;
    for (var g = DATA_START_ROW - 1; g < grid.length; g++) {
      var gCat = String(grid[g][GUIDE_CAT_COL - 1] || "").trim();
      var gSub = String(grid[g][GUIDE_SUBCAT_COL - 1] || "").trim();
      if (!gCat && !gSub) {
        emptyStreak++;
        if (emptyStreak >= 3) break;
        continue;
      }
      emptyStreak = 0;
      if (gCat.toLowerCase() === "category" && gSub.toLowerCase() === "subcategory") continue;

      var gTotal = toNumber(grid[g][GUIDE_TOTAL_COL - 1]);
      var gCurrent = toNumber(grid[g][guideCurCol - 1]);
      var gSheetPrev = toNumber(grid[g][guidePrevCol - 1]);
      var gAvg = toNumber(grid[g][GUIDE_AVG_COL - 1]);
      var gComp = computedSubTotals[gSub.toLowerCase()] || 0;
      var gPrev = isPreviousPeriod ? Math.max(gSheetPrev, gComp) : gSheetPrev;
      var gActive = isCurrentPeriod ? gCurrent : gComp;

      if (targetSubcategory) {
        if (gSub.toLowerCase() === targetSubcategory) {
          categoryFound = true;
          matchedCategory = gCat;
          matchedSubcategory = gSub;
          categoryAmount = gActive;
          categoryPrevAmount = gPrev;
          categoryTotalAmount = gTotal;
          categoryAvgAmount = gAvg;
          subcategories.push({
            category: gCat,
            subcategory: gSub,
            amount: gActive,
            current_amount: gCurrent,
            prev_amount: gPrev,
            total: gTotal,
            avg: gAvg
          });
          break;
        }
      } else if (categoryFound) {
        if (gCat.toLowerCase() === matchedCategory.toLowerCase() &&
            (gActive !== 0 || gPrev !== 0 || gTotal !== 0)) {
          subcategories.push({
            category: gCat,
            subcategory: gSub,
            amount: gActive,
            current_amount: gCurrent,
            prev_amount: gPrev,
            total: gTotal,
            avg: gAvg
          });
        }
      } else if (targetCategory && gSub.toLowerCase() === targetCategoryAsSub) {
        // Fallback: caller passed a subcategory name inside `category`.
        categoryFound = true;
        matchedCategory = gCat;
        matchedSubcategory = gSub;
        categoryAmount = gActive;
        categoryPrevAmount = gPrev;
        categoryTotalAmount = gTotal;
        categoryAvgAmount = gAvg;
        subcategories.push({
          category: gCat,
          subcategory: gSub,
          amount: gActive,
          current_amount: gCurrent,
          prev_amount: gPrev,
          total: gTotal,
          avg: gAvg
        });
      }
    }
  }

  return jsonResponse({
    ok: true,
    period: targetPeriod,
    current_period: currentPeriod,
    previous_period: previousPeriod,
    distinct_periods: distinctPeriods,
    income: periodIncome,
    expenses: periodExpenses,
    spent: periodExpenses,
    net_cash_flow: periodNet,
    remaining: periodNet,
    current_income: currentIncome,
    current_expenses: currentExpenses,
    current_net_cash_flow: currentNet,
    total_income: totalIncome,
    total_expenses: totalExpenses,
    total_net_cash_flow: totalNet,
    category: body.category || "",
    subcategory: body.subcategory || "",
    category_found: categoryFound,
    matched_category: matchedCategory,
    matched_subcategory: matchedSubcategory,
    category_amount: categoryAmount,
    category_prev_amount: categoryPrevAmount,
    category_total: categoryTotalAmount,
    category_avg: categoryAvgAmount,
    categories: categories,
    subcategories: subcategories
  });
}

function isoDateOf(date) {
  return Utilities.formatDate(date, Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
      .setMimeType(ContentService.MimeType.JSON);
}
