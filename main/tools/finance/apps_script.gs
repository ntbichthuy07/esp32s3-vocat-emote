// Google Apps Script Web App backing the ESP32 self.finance.* MCP tools.
//
// Setup:
//   1. Prepare a Google Sheet with a "Transactions" tab using the 2-zone layout
//      (Transaction Journal on the left in cols A-L; stacked Category Report & Category Guide
//      on the right in cols N-BB, separated by blank col M):
//      - Rows 1-3: Titles & summary KPIs
//          A1 = "TRANSACTION JOURNAL", N1 = "CATEGORY Report"
//          D2 = Current billing period label (e.g. "2026-12")
//          D3 = Current period net cash flow (E3 - F3)
//          E3 = Current period income, F3 = Current period expenses
//          J2 = Distinct period count
//          J3 (and C3) = All-time net cash flow (K3 - L3)
//          K3 = All-time income, L3 = All-time expenses
//      - Left Zone (Cols A-L, rows 4+): TRANSACTION JOURNAL
//          Row 4 headers:
//            ID | Date | Transaction Type | Description | Amount (VND) | Category | Subcategory
//            | Noted | Month | Year | Income | Expenses
//          Row 5+: Transaction rows (cols A-H input fields, cols I-L calculated formulas).
//      - Right Zone Top (Cols N-AD, rows 4-15+): CATEGORY Report
//          Row 4 headers:
//            Category | Subcategory | Vietnamese Description | TOTAL | AVG | <12 rolling periods S4:AD4>
//          Row 5+: Unique main categories in col N (spilled from N26:N999), all-time net magnitude
//            in col Q, per-period AVG in col R, and 12 rolling monthly totals in cols S-AD.
//      - Right Zone Bottom (Cols N-BB, rows 22-67+): CATEGORY GUIDE | HOW TO CLASSIFY
//          Row 22 title: N22 = "CATEGORY GUIDE | HOW TO CLASSIFY"
//          Row 25 headers (auto-detected if shifted):
//            Category | Subcategory | Vietnamese Description | TOTAL | AVG | <36 rolling periods S25:BB25>
//          Row 26+: Subcategory definitions in cols N-P, TOTAL in col Q, AVG in col R, and
//            36 rolling monthly totals in cols S-BB.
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
//   - The billing period (25th -> 24th cycle) is defined by the sheet's Month column (I) and
//     rolling period header rows (D2, S4:AD4, S25:BB25); this script reads those directly.
//   - Amount (col E) is always stored as a positive number; direction is determined by
//     Transaction Type (col C): "Expenses", "Income", or "Transfers".
//   - Read APIs (get_categories, get_monthly_spending, list_transactions) are strictly read-only
//     and never insert or overwrite formulas in the sheet.
//   - add_transaction writes into the first empty row after the last transaction in cols A-B
//     (never sheet.appendRow) so pre-filled formulas in cols I-L and side tables in cols N-BB
//     are preserved, and upgrades any un-migrated Month formula in col I to the 25th-cutoff cycle.
//   - delete_transaction clears cols A-H (and any non-formula cells in I-L) instead of calling
//     sheet.deleteRow(), so Category Report and Category Guide in cols N-BB are never shifted.
//   - Transaction handles support "<id>#<row>" or "#<row>" disambiguation when rows in the sheet
//     have manually copy-pasted duplicate IDs or blank IDs.

var SHARED_SECRET = "CHANGE_ME";
var SHEET_NAME = "Transactions";
var MAX_LIST_LIMIT = 30;
var MIN_META_COLS = 30;        // Covers A..AD (Journal + 12-month Category Report)
var MAX_META_COLS = 80;        // Covers A..BB (54 cols for 36-month Category Guide + growth)

// Row layout (1-based)
var REPORT_HEADER_ROW = 4;
var DATA_START_ROW = 5;
var DEFAULT_GUIDE_HEADER_ROW = 25;

// Left Zone: TRANSACTION JOURNAL columns A-L (1-based, rows 5+)
var COL_ID = 1;                // A: ID
var COL_DATE = 2;              // B: Date
var COL_TX_TYPE = 3;           // C: Transaction Type
var COL_DESCRIPTION = 4;       // D: Description
var COL_AMOUNT = 5;            // E: Amount (VND)
var COL_CATEGORY = 6;          // F: Category
var COL_SUBCATEGORY = 7;       // G: Subcategory
var COL_NOTED = 8;             // H: Noted
var COL_MONTH = 9;             // I: Month
var COL_YEAR = 10;             // J: Year
var COL_INCOME = 11;           // K: Income
var COL_EXPENSES = 12;         // L: Expenses
var JOURNAL_INPUT_WIDTH = 8;   // Cols A..H
var JOURNAL_CALC_WIDTH = 4;    // Cols I..L
var JOURNAL_TOTAL_WIDTH = 12;  // Cols A..L

// Summary KPI cell coordinates (1-based)
var SUMMARY_CURRENT_PERIOD_ROW = 2;
var SUMMARY_CURRENT_PERIOD_COL = 4;    // D2
var SUMMARY_DISTINCT_PERIOD_ROW = 2;
var SUMMARY_DISTINCT_PERIOD_COL = 10;  // J2

var SUMMARY_CURRENT_NET_ROW = 3;
var SUMMARY_CURRENT_NET_COL = 4;       // D3 (= E3 - F3)
var SUMMARY_CURRENT_INCOME_ROW = 3;
var SUMMARY_CURRENT_INCOME_COL = 5;    // E3 (= SUMIF(I5:I, D2, K5:K))
var SUMMARY_CURRENT_EXPENSES_ROW = 3;
var SUMMARY_CURRENT_EXPENSES_COL = 6;  // F3 (= SUMIF(I5:I, D2, L5:L))

var SUMMARY_TOTAL_NET_ALT_COL = 3;     // C3 (= K3 - L3)
var SUMMARY_TOTAL_NET_ROW = 3;
var SUMMARY_TOTAL_NET_COL = 10;        // J3 (= K3 - L3)
var SUMMARY_TOTAL_INCOME_ROW = 3;
var SUMMARY_TOTAL_INCOME_COL = 11;     // K3 (= SUM(K5:K))
var SUMMARY_TOTAL_EXPENSES_ROW = 3;
var SUMMARY_TOTAL_EXPENSES_COL = 12;   // L3 (= SUM(L5:L))

// Right Zone: stacked CATEGORY Report (rows 4..15+) and CATEGORY GUIDE (rows 25..67+) in cols N..BB
var RIGHT_CAT_COL = 14;          // N: Category
var RIGHT_SUBCAT_COL = 15;       // O: Subcategory (blank in Category Report, filled in Guide)
var RIGHT_DESC_COL = 16;         // P: Vietnamese Description
var RIGHT_TOTAL_COL = 17;        // Q: TOTAL
var RIGHT_AVG_COL = 18;          // R: AVG
var RIGHT_PERIOD_START_COL = 19; // S: Rolling billing periods (newest -> oldest: S..AD / S..BB)

var DEFAULT_CATEGORIES = [
  "Income",
  "Finance",
  "Personal",
  "Family",
  "Social",
  "Travel",
  "Living",
  "Shopping",
  "Other"
];

// Fallback parent categories when a former main category name is paired with an unknown custom subcategory.
var LEGACY_CATEGORY_FALLBACKS = {
  "education": "Personal",
  "health": "Personal",
  "food": "Shopping"
};

// Spelling & legacy aliases so natural LLM subcategory names map cleanly onto live sheet names.
var SUBCATEGORY_ALIASES = {
  "rental income": "Rent out",
  "rent income": "Rent out",
  "rent out": "Rent out",
  "asset": "Assest",
  "assets": "Assest",
  "assest": "Assest",
  "property": "Assest",
  "property purchase": "Assest",
  "real estate": "Assest",
  "loan received": "Loan",
  "loan repayment": "Loan",
  "loans": "Loan",
  "course": "Education",
  "courses": "Education",
  "coures": "Education",
  "workshops & seminars": "Education",
  "health insurance": "Personal Insurance",
  "insurance": "Personal Insurance",
  "medical": "Health",
  "medicine": "Health",
  "supplements": "Health",
  "healthcare": "Health",
  "fitness / gym membership": "Fitness",
  "gym": "Fitness",
  "donations and charity": "Donations & Charity",
  "charity": "Donations & Charity",
  "flights": "Travel Tour",
  "accommodation": "Travel Tour",
  "tour": "Travel Tour",
  "rent": "Rent & Billing",
  "billing": "Rent & Billing",
  "bills": "Rent & Billing",
  "utilities": "Rent & Billing",
  "rent and billing": "Rent & Billing",
  "furniture & appliances": "Home & Living",
  "household supplies": "Home & Living",
  "home and living": "Home & Living",
  "transit": "Transist",
  "transist": "Transist",
  "vehicle": "Transist",
  "vehicle fee": "Transist",
  "transport": "Transist",
  "transportation": "Transist",
  "hometown": "Transist",
  "intercity travel": "Transist",
  "food delivery": "Food",
  "dining out": "Food",
  "snacks": "Food",
  "snack": "Food",
  "snacks & desserts": "Food",
  "convenience store": "Food",
  "clothing": "Beauty",
  "clothes": "Beauty",
  "shoes": "Beauty",
  "bags & accessories": "Beauty",
  "bags and accessories": "Beauty",
  "cosmetic": "Beauty",
  "cosmetics": "Beauty",
  "comestic, beauty": "Beauty",
  "cosmetic, beauty": "Beauty",
  "cosmetics, beauty": "Beauty",
  "beauty": "Beauty",
  "gadgets": "Electronics",
  "home decor": "Decoration",
  "plants & gardening": "Decoration",
  "aquarium": "Decoration",
  "subscription": "Subcription",
  "subscriptions": "Subcription",
  "subcription": "Subcription"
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

// Computes the 25th -> 24th billing period label ("YYYY-MM") for a Date object.
function billingPeriodOfDate(date) {
  var billingDate = new Date(date.getTime());
  if (billingDate.getDate() < 25) {
    billingDate.setDate(1);
    billingDate.setMonth(billingDate.getMonth() - 1);
  }
  return Utilities.formatDate(billingDate, Session.getScriptTimeZone(), "yyyy-MM");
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

function isGuideBannerText(s) {
  var lower = String(s || "").trim().toLowerCase();
  return lower.indexOf("category guide") === 0 || lower.indexOf("use the category") === 0;
}

// Dynamically locates the 1-based header row of CATEGORY GUIDE in cols N-O (row 25 by default),
// so adding/removing main categories in CATEGORY Report above it never breaks guide lookups.
function findGuideHeaderRow(grid) {
  for (var r = DATA_START_ROW; r < grid.length; r++) {
    var colN = String(grid[r][RIGHT_CAT_COL - 1] || "").trim().toLowerCase();
    var colO = String(grid[r][RIGHT_SUBCAT_COL - 1] || "").trim().toLowerCase();
    if (colN === "category" && colO === "subcategory") {
      return r + 1;
    }
  }
  return DEFAULT_GUIDE_HEADER_ROW;
}

// Finds the 1-based column index matching `period` ("YYYY-MM") in a report/guide header row
// (cols S..AD for Category Report, cols S..BB for Category Guide), or -1 if out of window.
function findPeriodColInHeaderRow(headerRow, period) {
  if (!headerRow || !period) return -1;
  for (var c = RIGHT_PERIOD_START_COL - 1; c < headerRow.length; c++) {
    if (periodLabelOf(headerRow[c]) === period) {
      return c + 1;
    }
  }
  return -1;
}

// Reads standardized main categories dynamically from CATEGORY Report (col N, rows 5..guideHeaderRow-1),
// falling back to CATEGORY GUIDE (col N, rows guideHeaderRow+1..) and DEFAULT_CATEGORIES.
function extractAllowedCategoriesFromGrid(grid) {
  var guideHeaderRow = findGuideHeaderRow(grid);
  var reportEndIdx = Math.min(grid.length, guideHeaderRow - 1);
  var categories = [];

  for (var r = DATA_START_ROW - 1; r < reportEndIdx; r++) {
    var cat = String(grid[r][RIGHT_CAT_COL - 1] || "").trim();
    if (!cat || isGuideBannerText(cat)) {
      if (categories.length > 0) break;
      continue;
    }
    if (cat.toLowerCase() !== "category" && categories.indexOf(cat) === -1) {
      categories.push(cat);
    }
  }

  if (categories.length === 0) {
    var guide = extractCategoryGuideFromGrid(grid);
    for (var g = 0; g < guide.length; g++) {
      var gCat = guide[g].category;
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

// Reads CATEGORY GUIDE (cols N-P, rows below guideHeaderRow) as [{row, category, subcategory, description}].
function extractCategoryGuideFromGrid(grid) {
  var guideHeaderRow = findGuideHeaderRow(grid);
  var guide = [];
  var emptyStreak = 0;

  for (var r = guideHeaderRow; r < grid.length; r++) {
    var cat = String(grid[r][RIGHT_CAT_COL - 1] || "").trim();
    var subcat = String(grid[r][RIGHT_SUBCAT_COL - 1] || "").trim();
    var desc = String(grid[r][RIGHT_DESC_COL - 1] || "").trim();
    if (!cat && !subcat) {
      emptyStreak++;
      if (guide.length > 0 && emptyStreak >= 3) break;
      continue;
    }
    emptyStreak = 0;
    if (isGuideBannerText(cat)) continue;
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

// Reads the top metadata grid (rows 1..maxMetaRow, cols A..lastCol) in a single RPC call for
// KPIs (rows 2-3), Category Report (rows 4-15+), and Category Guide (rows 25-67+).
function readMetadataGrid(sheet) {
  var lastRow = Math.max(sheet.getLastRow(), DEFAULT_GUIDE_HEADER_ROW + 1);
  var lastCol = Math.min(Math.max(sheet.getLastColumn(), MIN_META_COLS), MAX_META_COLS);
  var readRows = Math.max(DEFAULT_GUIDE_HEADER_ROW + 1, Math.min(lastRow, 120));
  var grid = sheet.getRange(1, 1, readRows, lastCol).getValues();

  // Extend if Category Guide continues past row 120.
  if (lastRow > readRows) {
    var hasTailGuide = false;
    for (var checkIdx = Math.max(0, readRows - 3); checkIdx < readRows; checkIdx++) {
      var tailCat = String(grid[checkIdx][RIGHT_CAT_COL - 1] || "").trim();
      var tailSub = String(grid[checkIdx][RIGHT_SUBCAT_COL - 1] || "").trim();
      if (tailCat || tailSub) {
        hasTailGuide = true;
        break;
      }
    }
    if (hasTailGuide) {
      grid = sheet.getRange(1, 1, lastRow, lastCol).getValues();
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

// Resolves canonical Category (col F) and Subcategory (col G) using the live sheet lists.
// Because CATEGORY Report sums by col F and CATEGORY GUIDE sums by col G, any matched guide
// subcategory enforces its canonical parent category so the two tables never diverge.
function normalizeCategoryAndSubcategory(sheet, categoryInput, subcategoryInput) {
  var grid = readMetadataGrid(sheet);
  var allowed = extractAllowedCategoriesFromGrid(grid);
  var guide = extractCategoryGuideFromGrid(grid);

  var catRaw = String(categoryInput || "").trim();
  var subRaw = String(subcategoryInput || "").trim();
  if (subRaw && SUBCATEGORY_ALIASES[subRaw.toLowerCase()]) {
    subRaw = SUBCATEGORY_ALIASES[subRaw.toLowerCase()];
  }

  var resolvedCat = "";
  var resolvedSub = "";

  // 1. Match main category against Category Report (col N).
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

  // 3. Match subcategory against Category Guide (col O).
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

  if (!resolvedCat && catRaw && LEGACY_CATEGORY_FALLBACKS[catRaw.toLowerCase()]) {
    resolvedCat = LEGACY_CATEGORY_FALLBACKS[catRaw.toLowerCase()];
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
function normalizeTransactionType(txTypeInput, category, subcategory, rawSubcategoryInput) {
  var raw = String(txTypeInput || "").trim().toLowerCase();
  if (raw === "income") return "Income";
  if (raw === "expenses" || raw === "expense") return "Expenses";
  if (raw === "transfers" || raw === "transfer") return "Transfers";

  var catLower = String(category || "").toLowerCase();
  var subLower = String(subcategory || "").toLowerCase();
  var rawSubLower = String(rawSubcategoryInput || "").trim().toLowerCase();
  if (catLower === "income" ||
      subLower === "salary" ||
      subLower === "rent out" ||
      subLower === "rental income" ||
      subLower === "investment income" ||
      subLower === "other income" ||
      rawSubLower === "loan received") {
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

// Locates the target sheet row (1-based) in cols A-H for update/delete.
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

// Finds the next available row in the Transaction Journal (cols A-B, starting at row 5).
// Avoids sheet.appendRow() because cols I-L have pre-filled formulas and cols N-BB hold reports.
function findNextTransactionRow(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow < DATA_START_ROW) {
    return DATA_START_ROW;
  }
  var abValues = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, 2).getValues();
  var lastTxRow = DATA_START_ROW - 1;
  for (var i = 0; i < abValues.length; i++) {
    var hasId = String(abValues[i][0] || "").trim() !== "";
    var hasDate = abValues[i][1] !== "" && abValues[i][1] !== null;
    if (hasId || hasDate) {
      lastTxRow = DATA_START_ROW + i;
    }
  }
  return lastTxRow + 1;
}

// Ensures calculated columns I-L (Month, Year, Income, Expenses) on `row` use the canonical
// 25th -> 24th billing cycle and cash-flow formulas without disturbing valid existing formulas.
function syncCalculatedColumns(sheet, row) {
  var formulas = sheet.getRange(row, COL_MONTH, 1, JOURNAL_CALC_WIDTH).getFormulas()[0];
  var expectedFormulas = [
    '=IF(B' + row + '="","",TEXT(EDATE(B' + row + ',IF(DAY(B' + row + ')<25,-1,0)),"yyyy-mm"))',
    '=IF(I' + row + '="","",YEAR(B' + row + '))',
    '=IF(C' + row + '="Income",E' + row + ',0)',
    '=IF(C' + row + '="Expenses",E' + row + ',0)'
  ];

  // Upgrade template rows that still have plain TEXT(B<row>,"yyyy-mm") without the 25th cutoff.
  var monthFormula = String(formulas[0] || "");
  var has25thCycle = monthFormula !== "" && monthFormula.toUpperCase().indexOf("EDATE") !== -1;
  if (!has25thCycle) {
    sheet.getRange(row, COL_MONTH).setFormula(expectedFormulas[0]);
  }

  for (var offset = 1; offset < JOURNAL_CALC_WIDTH; offset++) {
    if (!formulas[offset]) {
      sheet.getRange(row, COL_MONTH + offset).setFormula(expectedFormulas[offset]);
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
  var txType = normalizeTransactionType(
      body.transaction_type, resolved.category, resolved.subcategory, body.subcategory);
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
  syncCalculatedColumns(sheet, targetRow);
  SpreadsheetApp.flush();

  var period = periodLabelOf(sheet.getRange(targetRow, COL_MONTH).getValue()) ||
      billingPeriodOfDate(date);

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
      ? normalizeTransactionType(body.transaction_type, resolved.category, resolved.subcategory, body.subcategory)
      : normalizeTransactionType(existing[2], resolved.category, resolved.subcategory, "");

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
  syncCalculatedColumns(sheet, row);
  SpreadsheetApp.flush();

  var period = periodLabelOf(sheet.getRange(row, COL_MONTH).getValue()) ||
      billingPeriodOfDate(date);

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

  // Clear only journal input columns A-H (and non-formula cells in I-L) instead of
  // sheet.deleteRow(), so Category Report and Category Guide in cols N-BB stay intact.
  sheet.getRange(row, COL_ID, 1, JOURNAL_INPUT_WIDTH).clearContent();
  var formulas = sheet.getRange(row, COL_MONTH, 1, JOURNAL_CALC_WIDTH).getFormulas()[0];
  for (var c = 0; c < JOURNAL_CALC_WIDTH; c++) {
    if (!formulas[c]) {
      sheet.getRange(row, COL_MONTH + c).clearContent();
    }
  }
  return jsonResponse({ok: true, deleted: true, id: rawHandle, row: row});
}

function detectCurrentAndPreviousPeriods(metaGrid) {
  var reportHeader = metaGrid[REPORT_HEADER_ROW - 1] || [];
  var currentPeriod = periodLabelOf(metaGrid[SUMMARY_CURRENT_PERIOD_ROW - 1][SUMMARY_CURRENT_PERIOD_COL - 1]) ||
      periodLabelOf(reportHeader[RIGHT_PERIOD_START_COL - 1]);

  if (!currentPeriod && metaGrid.length >= DEFAULT_GUIDE_HEADER_ROW) {
    var guideHeaderRow = findGuideHeaderRow(metaGrid);
    if (guideHeaderRow <= metaGrid.length) {
      currentPeriod = periodLabelOf(metaGrid[guideHeaderRow - 1][RIGHT_PERIOD_START_COL - 1]);
    }
  }

  var prevHeaderT = periodLabelOf(reportHeader[RIGHT_PERIOD_START_COL]);
  var prevPeriod = (/^\d{4}-\d{2}$/.test(prevHeaderT) && prevHeaderT !== currentPeriod)
      ? prevHeaderT
      : previousMonthOf(currentPeriod);

  return {
    current: currentPeriod,
    previous: prevPeriod
  };
}

// Resolves period keywords ("current"/"month", "previous"/"last_month", or explicit "YYYY-MM")
// using the sheet's live D2 and S4/T4 period cells.
function resolveSheetPeriod(metaGrid, rawMonth) {
  var m = String(rawMonth || "").trim();
  if (!m) return "";

  var periods = detectCurrentAndPreviousPeriods(metaGrid);
  var lower = m.toLowerCase();
  if (lower === "current" || lower === "month" || lower === "this_month") {
    return periods.current;
  }
  if (lower === "previous" || lower === "prev" || lower === "last_month") {
    return periods.previous;
  }
  return m;
}

// `start`/`end` are "YYYY-MM-DD" strings forming a half-open range, or both empty for no date filter.
// `month` ("current", "previous", or "YYYY-MM") filters on the sheet's Month column (I).
// Also supports optional `category`, `subcategory`, `transaction_type`, and `query` (keyword search).
function listTransactions(sheet, body) {
  var start = String(body.start || "").trim();
  var end = String(body.end || "").trim();
  var filterCatRaw = String(body.category || "").trim();
  var filterCategory = filterCatRaw.toLowerCase();
  var filterCatAsSub = (SUBCATEGORY_ALIASES[filterCategory] || filterCategory).toLowerCase();

  var filterSubRaw = String(body.subcategory || "").trim();
  if (filterSubRaw && SUBCATEGORY_ALIASES[filterSubRaw.toLowerCase()]) {
    filterSubRaw = SUBCATEGORY_ALIASES[filterSubRaw.toLowerCase()];
  }
  var filterSubcategory = filterSubRaw.toLowerCase();

  var filterTxTypeRaw = String(body.transaction_type || "").trim();
  var filterTxType = "";
  if (filterTxTypeRaw) {
    filterTxType = normalizeTransactionType(filterTxTypeRaw, "", "", "").toLowerCase();
  }

  var filterQuery = String(body.query || "").trim().toLowerCase();
  var limit = Math.min(Math.max(parseInt(body.limit, 10) || 10, 1), MAX_LIST_LIMIT);

  var filterMonth = String(body.month || "").trim();
  if (filterMonth) {
    var metaGrid = sheet.getRange(1, 1, REPORT_HEADER_ROW, RIGHT_PERIOD_START_COL + 2).getValues();
    filterMonth = resolveSheetPeriod(metaGrid, filterMonth);
  }

  var lastRow = sheet.getLastRow();
  var rows = [];
  var idCounts = {};

  if (lastRow >= DATA_START_ROW) {
    // Read cols A..I (ID through Month, 9 columns) in one call.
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

      var rowPeriod = periodLabelOf(data[i][COL_MONTH - COL_ID]) || billingPeriodOfDate(date);
      if (filterMonth && rowPeriod !== filterMonth) continue;

      var category = String(data[i][5] || "").trim();
      var subcategory = String(data[i][6] || "").trim();
      var noted = String(data[i][7] || "").trim();
      var rowSubCanonical = (SUBCATEGORY_ALIASES[subcategory.toLowerCase()] || subcategory).toLowerCase();

      if (filterCategory &&
          category.toLowerCase() !== filterCategory &&
          (filterSubcategory || rowSubCanonical !== filterCatAsSub)) {
        continue;
      }
      if (filterSubcategory && rowSubCanonical !== filterSubcategory) continue;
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

// Strictly read-only: reads summary KPIs (D2, J2, C3:F3, J3:L3), CATEGORY Report (N4:AD15+),
// and CATEGORY GUIDE (N25:BB67+). Supports querying the current period (default), previous period
// ("last_month" / "previous"), or any explicit billing cycle "YYYY-MM" (matching directly against
// the 12-month S4:AD4 and 36-month S25:BB25 rolling columns, with Journal fallback for older cycles).
function getMonthlySpending(sheet, body) {
  var grid = readMetadataGrid(sheet);
  var guideHeaderRow = findGuideHeaderRow(grid);
  var reportHeader = grid[REPORT_HEADER_ROW - 1] || [];
  var guideHeader = (guideHeaderRow <= grid.length ? grid[guideHeaderRow - 1] : []) || [];

  var periods = detectCurrentAndPreviousPeriods(grid);
  var currentPeriod = periods.current;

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
  var comparisonPrevPeriod = isCurrentPeriod ? periods.previous : previousMonthOf(targetPeriod);

  var repCurCol = findPeriodColInHeaderRow(reportHeader, currentPeriod);
  var repTargetCol = findPeriodColInHeaderRow(reportHeader, targetPeriod);
  var repPrevCol = findPeriodColInHeaderRow(reportHeader, comparisonPrevPeriod);

  var guideCurCol = findPeriodColInHeaderRow(guideHeader, currentPeriod);
  var guideTargetCol = findPeriodColInHeaderRow(guideHeader, targetPeriod);
  var guidePrevCol = findPeriodColInHeaderRow(guideHeader, comparisonPrevPeriod);

  // Summary cells D3:F3 only hold the current period; scan Journal cols A..L when querying a
  // non-current period (or if a requested period falls outside the 12/36-month rolling columns).
  var periodIncome = currentIncome;
  var periodExpenses = currentExpenses;
  var periodNet = currentNet;
  var computedCatSigned = {};
  var computedSubSigned = {};

  if (!isCurrentPeriod || repTargetCol < 0 || repPrevCol < 0 || guideTargetCol < 0 || guidePrevCol < 0) {
    if (!isCurrentPeriod) {
      periodIncome = 0;
      periodExpenses = 0;
    }
    var lastRow = sheet.getLastRow();
    if (lastRow >= DATA_START_ROW) {
      var journal = sheet.getRange(DATA_START_ROW, COL_ID, lastRow - DATA_START_ROW + 1, JOURNAL_TOTAL_WIDTH).getValues();
      for (var j = 0; j < journal.length; j++) {
        var jDate = journal[j][COL_DATE - COL_ID];
        if (!(jDate instanceof Date)) continue;
        var jMonth = periodLabelOf(journal[j][COL_MONTH - COL_ID]) || billingPeriodOfDate(jDate);
        if (jMonth !== targetPeriod && jMonth !== comparisonPrevPeriod) continue;

        var jType = String(journal[j][COL_TX_TYPE - COL_ID] || "").trim();
        var jAmt = toNumber(journal[j][COL_AMOUNT - COL_ID]);
        var jCat = String(journal[j][COL_CATEGORY - COL_ID] || "").trim().toLowerCase();
        var jSub = String(journal[j][COL_SUBCATEGORY - COL_ID] || "").trim().toLowerCase();
        var jInc = toNumber(journal[j][COL_INCOME - COL_ID]);
        var jExp = toNumber(journal[j][COL_EXPENSES - COL_ID]);

        var effInc = (jInc !== 0 || jType !== "Income") ? jInc : jAmt;
        var effExp = (jExp !== 0 || jType !== "Expenses") ? jExp : jAmt;
        var signedDelta = effInc - effExp;

        if (!isCurrentPeriod && jMonth === targetPeriod) {
          periodIncome += effInc;
          periodExpenses += effExp;
        }

        if (jCat) {
          if (!computedCatSigned[jMonth]) computedCatSigned[jMonth] = {};
          computedCatSigned[jMonth][jCat] = (computedCatSigned[jMonth][jCat] || 0) + signedDelta;
        }
        if (jSub) {
          if (!computedSubSigned[jMonth]) computedSubSigned[jMonth] = {};
          computedSubSigned[jMonth][jSub] = (computedSubSigned[jMonth][jSub] || 0) + signedDelta;
        }
      }
    }
    if (!isCurrentPeriod) {
      periodNet = periodIncome - periodExpenses;
    }
  }

  function fallbackCatAmount(periodKey, catLower) {
    if (!periodKey || !computedCatSigned[periodKey]) return 0;
    return Math.abs(computedCatSigned[periodKey][catLower] || 0);
  }

  function fallbackSubAmount(periodKey, subLower) {
    if (!periodKey || !computedSubSigned[periodKey]) return 0;
    return Math.abs(computedSubSigned[periodKey][subLower] || 0);
  }

  var rawCatInput = String(body.category || "").trim();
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

  // Read CATEGORY Report (cols N..AD, rows 5..guideHeaderRow-1).
  var reportEndIdx = Math.min(grid.length, guideHeaderRow - 1);
  var categories = [];
  for (var r = DATA_START_ROW - 1; r < reportEndIdx; r++) {
    var cat = String(grid[r][RIGHT_CAT_COL - 1] || "").trim();
    if (!cat || isGuideBannerText(cat)) {
      if (categories.length > 0) break;
      continue;
    }
    if (cat.toLowerCase() === "category") continue;

    var catLowerKey = cat.toLowerCase();
    var totalAmt = toNumber(grid[r][RIGHT_TOTAL_COL - 1]);
    var avgAmt = toNumber(grid[r][RIGHT_AVG_COL - 1]);
    var curAmt = repCurCol > 0 ? toNumber(grid[r][repCurCol - 1]) : 0;
    var activeAmt = repTargetCol > 0
        ? toNumber(grid[r][repTargetCol - 1])
        : fallbackCatAmount(targetPeriod, catLowerKey);
    var prevAmt = repPrevCol > 0
        ? toNumber(grid[r][repPrevCol - 1])
        : fallbackCatAmount(comparisonPrevPeriod, catLowerKey);

    categories.push({
      category: cat,
      amount: activeAmt,
      current_amount: curAmt,
      prev_amount: prevAmt,
      total: totalAmt,
      avg: avgAmt
    });

    if (!targetSubcategory && targetCategory && catLowerKey === targetCategory) {
      categoryFound = true;
      matchedCategory = cat;
      categoryAmount = activeAmt;
      categoryPrevAmount = prevAmt;
      categoryTotalAmount = totalAmt;
      categoryAvgAmount = avgAmt;
    }
  }

  // Read CATEGORY GUIDE (cols N..BB, rows below guideHeaderRow) when category/subcategory details are requested.
  var subcategories = [];
  if (targetCategory || targetSubcategory) {
    var emptyStreak = 0;
    for (var g = guideHeaderRow; g < grid.length; g++) {
      var gCat = String(grid[g][RIGHT_CAT_COL - 1] || "").trim();
      var gSub = String(grid[g][RIGHT_SUBCAT_COL - 1] || "").trim();
      if (!gCat && !gSub) {
        emptyStreak++;
        if (emptyStreak >= 3) break;
        continue;
      }
      emptyStreak = 0;
      if (isGuideBannerText(gCat)) continue;
      if (gCat.toLowerCase() === "category" && gSub.toLowerCase() === "subcategory") continue;

      var gSubLower = gSub.toLowerCase();
      var gTotal = toNumber(grid[g][RIGHT_TOTAL_COL - 1]);
      var gAvg = toNumber(grid[g][RIGHT_AVG_COL - 1]);
      var gCurrent = guideCurCol > 0 ? toNumber(grid[g][guideCurCol - 1]) : 0;
      var gActive = guideTargetCol > 0
          ? toNumber(grid[g][guideTargetCol - 1])
          : fallbackSubAmount(targetPeriod, gSubLower);
      var gPrev = guidePrevCol > 0
          ? toNumber(grid[g][guidePrevCol - 1])
          : fallbackSubAmount(comparisonPrevPeriod, gSubLower);

      if (targetSubcategory) {
        if (gSubLower === targetSubcategory) {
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
      } else if (targetCategory && gSubLower === targetCategoryAsSub) {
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
    previous_period: comparisonPrevPeriod,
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
