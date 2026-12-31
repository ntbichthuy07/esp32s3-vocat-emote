#ifndef FINANCE_SERVICE_H
#define FINANCE_SERVICE_H

#include <string>
#include <vector>

// One recorded transaction from the Transaction Journal (cols G-R, rows 5+).
struct FinanceTransaction {
    std::string id;                // Unique handle ("<id>", "<id>#<row>", or "#<row>")
    int row = 0;                   // 1-based Google Sheet row
    std::string date;              // "YYYY-MM-DD" (col H)
    std::string period;            // "YYYY-MM" billing cycle from Month column (col O)
    std::string transaction_type;  // "Expenses", "Income", or "Transfers" (col I)
    std::string description;       // Col J
    long long amount = 0;          // VND, always positive (col K)
    std::string category;          // Col L
    std::string subcategory;       // Col M
    std::string noted;             // Col N
};

struct FinanceListFilter {
    std::string period;            // "", "today", "yesterday", "day_before_yesterday", "week",
                                   // "month"/"current", "last_month"/"previous", "YYYY-MM",
                                   // or "YYYY-MM-DD"
    std::string category;          // Optional main category filter
    std::string subcategory;       // Optional subcategory filter
    std::string transaction_type;  // Optional "Expenses", "Income", or "Transfers"
    std::string query;             // Optional case-insensitive keyword search
    int limit = 10;
};

struct FinanceTransactionList {
    std::string period;        // Resolved period label, or empty if unfiltered
    int total_matching = 0;    // Total matching rows before `limit`
    long long sum_amount = 0;  // Sum of `amount` across all matching rows (VND)
    std::vector<FinanceTransaction> transactions;
};

struct FinanceMutationResult {
    std::string id;
    int row = 0;
    std::string date;
    std::string period;
    // Normalized by Apps Script against live CATEGORY Report (col A) and CATEGORY GUIDE (cols T-U).
    std::string transaction_type;
    std::string category;
    std::string subcategory;
    std::string description;
    std::string noted;
    long long amount = 0;  // VND, always positive
};

// Category row from CATEGORY Report (cols A-E, rows 5+):
// A = Category, B = TOTAL, C = AVG, D = Previous period, E = Current period.
struct FinanceCategoryMonthly {
    std::string category;
    long long amount = 0;       // VND, requested billing period (col E for current, col D for prev)
    long long prev_amount = 0;  // VND, previous billing period (col D)
    long long total = 0;        // VND, all-time total (col B)
    long long avg = 0;          // VND, average per billing period (col C)
};

// Subcategory row from CATEGORY GUIDE (cols T-Z, rows 5+):
// T = Category, U = Subcategory, V = Vietnamese Description, W = TOTAL,
// X = Current period, Y = Previous period, Z = AVG.
struct FinanceSubcategoryMonthly {
    std::string category;
    std::string subcategory;
    long long amount = 0;       // VND, requested billing period (col X for current)
    long long prev_amount = 0;  // VND, previous billing period (col Y or computed)
    long long total = 0;        // VND, all-time total (col W)
    long long avg = 0;          // VND, average per billing period (col Z)
};

// Financial KPIs and category breakdown from the Transactions sheet:
// J2 = current period, P2 = distinct period count,
// K3 = current income, L3 = current expenses, J3 = current net cash flow,
// Q3 = all-time income, R3 = all-time expenses, P3/I3 = all-time net cash flow,
// A5:E = CATEGORY Report, T5:Z = CATEGORY GUIDE.
struct FinanceMonthlySpending {
    std::string period;                 // Target period reported
    std::string current_period;         // J2 (e.g. "2026-12")
    std::string previous_period;        // D4 (e.g. "2026-11")
    int distinct_periods = 0;           // P2
    long long income = 0;               // VND, target period (K3 when current)
    long long expenses = 0;             // VND, target period (L3 when current)
    long long net_cash_flow = 0;        // VND, target period (J3 when current)
    long long total_income = 0;         // VND, all-time (Q3)
    long long total_expenses = 0;       // VND, all-time (R3)
    long long total_net_cash_flow = 0;  // VND, all-time (P3 / I3)
    std::string category;
    std::string subcategory;
    bool category_found = false;
    std::string matched_category;
    std::string matched_subcategory;
    long long category_amount = 0;       // VND, target period for matched category/subcategory
    long long category_prev_amount = 0;  // VND, previous period for matched category/subcategory
    long long category_total = 0;        // VND, all-time total for matched category/subcategory
    long long category_avg = 0;          // VND, per-period avg for matched category/subcategory
    std::vector<FinanceCategoryMonthly> categories;
    std::vector<FinanceSubcategoryMonthly> subcategories;
};

// Talks to a Google Apps Script Web App backed by the "Transactions" Google Sheet tab.
// Deploy apps_script.gs (in this directory) as a Web App and fill in tools/service_config.h
// (copy from service_config.example.h) before using any method below.
class FinanceService {
public:
    // Appends one transaction into the next empty row of the Transaction Journal (cols G-N).
    // `amount` is stored as a positive VND value; `transaction_type` is "Expenses", "Income",
    // "Transfers", or "" (auto-inferred from category/subcategory). `date` is "today" (default
    // when empty), "yesterday", "day_before_yesterday", or "YYYY-MM-DD".
    static bool AddTransaction(long long amount, const std::string& transaction_type,
                               const std::string& category, const std::string& subcategory,
                               const std::string& description, const std::string& noted,
                               const std::string& date, FinanceMutationResult& out_result,
                               std::string& out_error);

    // Partially or fully updates an existing transaction by `id` (supports "<id>#<row>" /
    // "#<row>"). Pass `amount < 0` or empty strings for fields that should remain unchanged.
    static bool UpdateTransaction(const std::string& id, long long amount,
                                  const std::string& transaction_type, const std::string& category,
                                  const std::string& subcategory, const std::string& description,
                                  const std::string& noted, const std::string& date,
                                  FinanceMutationResult& out_result, std::string& out_error);

    // Clears cols G-N of the transaction with the given `id` without deleting the sheet row
    // (preserving pre-filled formulas in O-R and side reports in A-E and T-Z).
    static bool DeleteTransaction(const std::string& id, std::string& out_error);

    // Fetches up to `filter.limit` transactions (most recent first) matching optional `period`,
    // `category`, `subcategory`, `transaction_type`, and `query` filters.
    static bool ListTransactions(const FinanceListFilter& filter, FinanceTransactionList& out_list,
                                 std::string& out_error);

    // Fetches billing-period spending, income, net cash flow, and category/subcategory breakdown.
    // `period` may be "" / "month" / "current" (default), "last_month" / "previous", or "YYYY-MM".
    static bool GetMonthlySpending(const std::string& period, const std::string& category,
                                   const std::string& subcategory,
                                   FinanceMonthlySpending& out_result, std::string& out_error);
};

#endif  // FINANCE_SERVICE_H
