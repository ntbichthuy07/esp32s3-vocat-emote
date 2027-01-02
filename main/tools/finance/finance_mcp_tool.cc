#include "finance_mcp_tool.h"

#include <esp_log.h>
#include <cJSON.h>

#include <string>

#include "finance_service.h"

#define TAG "FinanceMcpTool"

namespace {

constexpr const char* kTransactionTypeHelp =
    "`Expenses` (money spent/repaid), `Income` (money received/borrowed/withdrawn), or "
    "`Transfers` (moving money between own accounts). Amount is always positive; always pass "
    "explicitly for Finance items (`Loan`, `Investments`, `Fund`), or leave empty to auto-infer.";

constexpr const char* kCategoryNames =
    "`Income`, `Finance`, `Personal`, `Family`, `Social`, `Travel`, `Living`, `Shopping`, `Other`";

constexpr const char* kSubcategoryGuide =
    "Exact subcategory from the sheet's Category Guide (parent category is auto-aligned if "
    "matched): "
    "Income: `Salary` (luong chinh), `Rent out` (thu nhap cho thue); "
    "Finance: `Investments` (dau tu chung khoan), `Investment Income` (co tuc/loi nhuan), `Fund` "
    "(quy dau tu), `Gold` (vang), `Deposit` (gui tiet kiem), `Assest` (tai san/bat dong san), "
    "`Loan` (khoan vay/tra vay), `Lending` (cho vay); "
    "Personal: `Education` (khoa hoc/dao tao/ngoai ngu/workshop), `Personal Insurance` (bao hiem "
    "suc khoe), `JCT` (chi tieu JCT/fandom), `Health` (kham chua benh/thuoc), `Fitness` "
    "(gym/yoga); "
    "Family: `Family` (chi tieu gia dinh), `Sister` (Van van), `Pet` (thu cung); "
    "Social: `Relatives` (ho hang), `Friends` (ban be), `Colleague` (dong nghiep), "
    "`Donations & Charity` (tu thien/quyen gop); "
    "Travel: `Travel Tour` (khach san/ve may bay/tour/du lich/visa); "
    "Living: `Rent & Billing` (thue nha/dien nuoc/internet/phone), `Home & Living` (noi that/do "
    "gia dung), `Transist` (xang/gui xe/bao duong/grab/taxi/metro/ship/ve que), `Groceries` (di "
    "cho/sieu thi); "
    "Shopping: `Food` (dat do an/an ngoai/ca phe/tra sua/cua hang tien loi/an vat), `Skincare` "
    "(cham soc da/clinic), `Beauty` (quan ao/giay dep/tui xach/phu kien/my pham/lam dep/salon), "
    "`Electronics` (dien tu/cong nghe), `Decoration` (trang tri/ca canh/cay canh), `Subcription` "
    "(Netflix/ChatGPT/iCloud/apps), `Other Shopping` (mua sam khac); "
    "Other: `Cash Adjustment` (dieu chinh tien mat), `Pending Review` (cho kiem tra).";

constexpr const char* kPeriodHelp =
    "`today`, `yesterday`, `day_before_yesterday`, `week` (Mon-Sun), `month` (current 25th->24th "
    "billing cycle), `last_month` (previous billing cycle), explicit billing cycle `YYYY-MM` "
    "(e.g. `2026-11`), or explicit day `YYYY-MM-DD`.";

constexpr const char* kSpeechNote =
    "Read monetary strings verbatim with all units (e.g. '40 triệu 791 nghìn 48 đồng', '1 triệu "
    "không trăm lẻ 9 nghìn'); never round or rewrite as raw digit strings.";

// Formats an exact VND integer into explicit Vietnamese place-value groups (`tỷ`, `triệu`,
// `nghìn`, `đồng`) so the voice LLM and TTS read every group without skipping units or digits:
//   - 40,791,048 -> "40 triệu 791 nghìn 48 đồng"
//   - 1,009,000  -> "1 triệu không trăm lẻ 9 nghìn"
//   - 1,050,000  -> "1 triệu không trăm 50 nghìn"
//   - 85,000     -> "85 nghìn"
std::string FormatVndForSpeech(long long amount) {
    if (amount == 0) {
        return "0 đồng";
    }
    bool negative = amount < 0;
    long long abs_val = negative ? -amount : amount;

    long long billions = abs_val / 1000000000LL;
    long long millions = (abs_val / 1000000LL) % 1000LL;
    long long thousands = (abs_val / 1000LL) % 1000LL;
    long long dong = abs_val % 1000LL;

    std::string out = negative ? "âm " : "";
    bool has_higher = false;

    auto append_middle_group = [&](long long group, const char* unit) {
        if (group <= 0) {
            return;
        }
        if (has_higher) {
            if (group < 10) {
                out += " không trăm lẻ " + std::to_string(group) + " " + unit;
            } else if (group < 100) {
                out += " không trăm " + std::to_string(group) + " " + unit;
            } else {
                out += " " + std::to_string(group) + " " + unit;
            }
        } else {
            out += std::to_string(group) + " " + unit;
            has_higher = true;
        }
    };

    if (billions > 0) {
        out += std::to_string(billions) + " tỷ";
        has_higher = true;
    }
    append_middle_group(millions, "triệu");
    append_middle_group(thousands, "nghìn");

    if (dong > 0) {
        if (has_higher) {
            out += (dong < 10 ? " lẻ " : " ") + std::to_string(dong) + " đồng";
        } else {
            out += std::to_string(dong) + " đồng";
        }
    }

    return out;
}

void AddSpokenVndField(cJSON* obj, const char* key, long long amount) {
    cJSON_AddStringToObject(obj, key, FormatVndForSpeech(amount).c_str());
}

void PopulateMutationJson(cJSON* root, const FinanceMutationResult& result) {
    cJSON_AddStringToObject(root, "id", result.id.c_str());
    if (result.row > 0) {
        cJSON_AddNumberToObject(root, "row", result.row);
    }
    if (!result.date.empty()) {
        cJSON_AddStringToObject(root, "date", result.date.c_str());
    }
    if (!result.period.empty()) {
        cJSON_AddStringToObject(root, "period", result.period.c_str());
    }
    cJSON_AddStringToObject(root, "transaction_type", result.transaction_type.c_str());
    AddSpokenVndField(root, "amount", result.amount);
    cJSON_AddStringToObject(root, "category", result.category.c_str());
    cJSON_AddStringToObject(root, "subcategory", result.subcategory.c_str());
    if (!result.description.empty()) {
        cJSON_AddStringToObject(root, "description", result.description.c_str());
    }
    if (!result.noted.empty()) {
        cJSON_AddStringToObject(root, "noted", result.noted.c_str());
    }
}

}  // namespace

void FinanceMcpTool::Initialize() {
    auto& mcp_server = McpServer::GetInstance();

    mcp_server.AddTool(
        "self.finance.add_transaction",
        std::string(
            "Record one transaction in the user's personal finance ledger. Convert spoken "
            "Vietnamese "
            "amounts to positive VND integers first (80 nghin -> 80000, 1 trieu 2 -> 1200000).\n"
            "Args:\n"
            "  `amount`: Positive VND integer.\n"
            "  `transaction_type`: ") +
            kTransactionTypeHelp +
            "\n"
            "  `category`: One of " +
            kCategoryNames +
            ".\n"
            "  `subcategory`: " +
            kSubcategoryGuide +
            "\n"
            "  `description`: Short description (e.g. item/merchant).\n"
            "  `noted`: Optional extra note.\n"
            "  `date`: `today` (default), `yesterday`, `day_before_yesterday`, or `YYYY-MM-DD`.\n"
            "Return: JSON confirmation including `id` and billing `period`.",
        PropertyList({
            Property("amount", kPropertyTypeInteger, 0, 2000000000),
            Property("transaction_type", kPropertyTypeString, std::string("")),
            Property("category", kPropertyTypeString, std::string("")),
            Property("subcategory", kPropertyTypeString, std::string("")),
            Property("description", kPropertyTypeString, std::string("")),
            Property("noted", kPropertyTypeString, std::string("")),
            Property("date", kPropertyTypeString, std::string("today")),
        }),
        [](const PropertyList& properties) -> ToolResult {
            return HandleAddTransaction(properties);
        });

    mcp_server.AddTool(
        "self.finance.update_transaction",
        std::string(
            "Partially or fully update a previously recorded transaction by `id` (from "
            "add_transaction or list_transactions; ask the user first if multiple rows could "
            "match). Pass ONLY the fields that need changing; omit or leave defaults (`amount=-1`, "
            "empty strings) to keep existing values untouched.\n"
            "Args:\n"
            "  `id`: Transaction handle (`<id>` or `<id>#<row>`).\n"
            "  `amount`: New VND amount, or `-1` to keep existing.\n"
            "  `transaction_type`: `Expenses`, `Income`, `Transfers`, or empty to keep existing.\n"
            "  `category`: One of ") +
            kCategoryNames +
            ", or empty to keep existing.\n"
            "  `subcategory`: New subcategory (see add_transaction), or empty to keep existing.\n"
            "  `description`: New description, or empty to keep existing.\n"
            "  `noted`: New extra note, or empty to keep existing.\n"
            "  `date`: `today`, `yesterday`, `day_before_yesterday`, `YYYY-MM-DD`, or empty to "
            "keep existing.",
        PropertyList({
            Property("id", kPropertyTypeString),
            Property("amount", kPropertyTypeInteger, -1, -1, 2000000000),
            Property("transaction_type", kPropertyTypeString, std::string("")),
            Property("category", kPropertyTypeString, std::string("")),
            Property("subcategory", kPropertyTypeString, std::string("")),
            Property("description", kPropertyTypeString, std::string("")),
            Property("noted", kPropertyTypeString, std::string("")),
            Property("date", kPropertyTypeString, std::string("")),
        }),
        [](const PropertyList& properties) -> ToolResult {
            return HandleUpdateTransaction(properties);
        });

    mcp_server.AddTool(
        "self.finance.list_transactions",
        std::string(
            "Search or list individual recorded transactions (most recent first), with total count "
            "and sum of matching rows. Use to review spending/income items or look up an `id` "
            "before update/delete. Monetary fields are pre-formatted in Vietnamese units (e.g. "
            "'40 triệu 791 nghìn 48 đồng', '1 triệu không trăm lẻ 9 nghìn') — read every group "
            "verbatim without rounding or converting back to raw digits.\n"
            "Args:\n"
            "  `period`: ") +
            kPeriodHelp +
            " Leave empty for all time.\n"
            "  `category`: Optional filter (" +
            kCategoryNames +
            ").\n"
            "  `subcategory`: Optional subcategory filter (e.g. `Food`, `Transist`, `JCT`, "
            "`Sister`).\n"
            "  `transaction_type`: Optional `Expenses`, `Income`, or `Transfers`.\n"
            "  `query`: Optional keyword match against description/note (e.g. `shopee`, "
            "`katinat`).\n"
            "  `limit`: Max items to return (1-20, default 10).",
        PropertyList({
            Property("period", kPropertyTypeString, std::string("")),
            Property("category", kPropertyTypeString, std::string("")),
            Property("subcategory", kPropertyTypeString, std::string("")),
            Property("transaction_type", kPropertyTypeString, std::string("")),
            Property("query", kPropertyTypeString, std::string("")),
            Property("limit", kPropertyTypeInteger, 10, 1, 20),
        }),
        [](const PropertyList& properties) -> ToolResult {
            return HandleListTransactions(properties);
        });

    mcp_server.AddTool(
        "self.finance.delete_transaction",
        "Delete one recorded transaction by `id` (clears its journal cells without shifting side "
        "reports). Get `id` from the last add_transaction call or via list_transactions; ask "
        "first if multiple transactions could match.\n"
        "Args:\n"
        "  `id`: Transaction handle (`<id>` or `<id>#<row>`).",
        PropertyList({
            Property("id", kPropertyTypeString),
        }),
        [](const PropertyList& properties) -> ToolResult {
            return HandleDeleteTransaction(properties);
        });

    mcp_server.AddTool(
        "self.finance.get_monthly_spending",
        std::string(
            "Get financial KPIs (income, expenses, net cash flow, all-time totals/averages) and "
            "category/subcategory breakdown for a 25th->24th billing cycle from the sheet (12 "
            "rolling cycles in Category Report, 36 rolling cycles in Category Guide). "
            "Monetary values are pre-formatted into exact Vietnamese unit groups (e.g. '40 triệu "
            "791 nghìn 48 đồng', '1 triệu không trăm lẻ 9 nghìn') — speak every unit group "
            "verbatim without rounding, dropping digits, or rewriting as raw 7+ digit numbers.\n"
            "- Current cycle ('thang nay tieu/thu/du bao nhieu'): default `period='month'`.\n"
            "- Previous cycle or comparison ('thang truoc tieu bao nhieu / so voi thang truoc'): "
            "pass `period='last_month'` (or compare `amount` vs `prev_amount` in `categories`).\n"
            "- Specific cycle: pass `period='YYYY-MM'` (e.g. `2026-09`).\n"
            "- Category/subcategory drill-down ('tien an / mua sam thang nay'): pass `category` "
            "and/or `subcategory`.\n"
            "Args:\n"
            "  `period`: `month` (default, current cycle), `last_month` (previous cycle), or "
            "`YYYY-MM`.\n"
            "  `category`: Optional main category (") +
            kCategoryNames +
            ").\n"
            "  `subcategory`: Optional subcategory (e.g. `Food`, `Rent & Billing`, `Groceries`, "
            "`Loan`, `JCT`).",
        PropertyList({
            Property("period", kPropertyTypeString, std::string("month")),
            Property("category", kPropertyTypeString, std::string("")),
            Property("subcategory", kPropertyTypeString, std::string("")),
        }),
        [](const PropertyList& properties) -> ToolResult {
            return HandleGetMonthlySpending(properties);
        });

    ESP_LOGI(TAG, "FinanceMcpTool initialized");
}

ToolResult FinanceMcpTool::HandleAddTransaction(const PropertyList& properties) {
    auto amount = properties["amount"].value<int>();
    auto transaction_type = properties["transaction_type"].value<std::string>();
    auto category = properties["category"].value<std::string>();
    auto subcategory = properties["subcategory"].value<std::string>();
    auto description = properties["description"].value<std::string>();
    auto noted = properties["noted"].value<std::string>();
    auto date = properties["date"].value<std::string>();

    FinanceMutationResult result;
    std::string error;
    if (!FinanceService::AddTransaction(amount, transaction_type, category, subcategory,
                                        description, noted, date, result, error)) {
        return std::unexpected(error);
    }

    cJSON* root = cJSON_CreateObject();
    if (root == nullptr) {
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddBoolToObject(root, "recorded", true);
    PopulateMutationJson(root, result);
    return root;
}

ToolResult FinanceMcpTool::HandleUpdateTransaction(const PropertyList& properties) {
    auto id = properties["id"].value<std::string>();
    auto amount = properties["amount"].value<int>();
    auto transaction_type = properties["transaction_type"].value<std::string>();
    auto category = properties["category"].value<std::string>();
    auto subcategory = properties["subcategory"].value<std::string>();
    auto description = properties["description"].value<std::string>();
    auto noted = properties["noted"].value<std::string>();
    auto date = properties["date"].value<std::string>();

    FinanceMutationResult result;
    std::string error;
    if (!FinanceService::UpdateTransaction(id, amount, transaction_type, category, subcategory,
                                           description, noted, date, result, error)) {
        return std::unexpected(error);
    }

    cJSON* root = cJSON_CreateObject();
    if (root == nullptr) {
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddBoolToObject(root, "updated", true);
    PopulateMutationJson(root, result);
    return root;
}

ToolResult FinanceMcpTool::HandleListTransactions(const PropertyList& properties) {
    FinanceListFilter filter;
    filter.period = properties["period"].value<std::string>();
    filter.category = properties["category"].value<std::string>();
    filter.subcategory = properties["subcategory"].value<std::string>();
    filter.transaction_type = properties["transaction_type"].value<std::string>();
    filter.query = properties["query"].value<std::string>();
    filter.limit = properties["limit"].value<int>();

    FinanceTransactionList list;
    std::string error;
    if (!FinanceService::ListTransactions(filter, list, error)) {
        return std::unexpected(error);
    }

    cJSON* root = cJSON_CreateObject();
    if (root == nullptr) {
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddStringToObject(root, "speech_note", kSpeechNote);
    cJSON_AddStringToObject(root, "period", list.period.empty() ? "all" : list.period.c_str());
    cJSON_AddNumberToObject(root, "total_matching", list.total_matching);
    AddSpokenVndField(root, "sum_amount", list.sum_amount);
    cJSON_AddNumberToObject(root, "count", static_cast<double>(list.transactions.size()));

    cJSON* transactions = cJSON_CreateArray();
    if (transactions == nullptr) {
        cJSON_Delete(root);
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddItemToObject(root, "transactions", transactions);

    for (const auto& transaction : list.transactions) {
        cJSON* item = cJSON_CreateObject();
        if (item == nullptr) {
            continue;
        }
        cJSON_AddStringToObject(item, "id", transaction.id.c_str());
        cJSON_AddStringToObject(item, "date", transaction.date.c_str());
        if (!transaction.period.empty()) {
            cJSON_AddStringToObject(item, "period", transaction.period.c_str());
        }
        cJSON_AddStringToObject(item, "transaction_type", transaction.transaction_type.c_str());
        cJSON_AddStringToObject(item, "description", transaction.description.c_str());
        AddSpokenVndField(item, "amount", transaction.amount);
        cJSON_AddStringToObject(item, "category", transaction.category.c_str());
        cJSON_AddStringToObject(item, "subcategory", transaction.subcategory.c_str());
        if (!transaction.noted.empty()) {
            cJSON_AddStringToObject(item, "noted", transaction.noted.c_str());
        }
        cJSON_AddItemToArray(transactions, item);
    }

    return root;
}

ToolResult FinanceMcpTool::HandleDeleteTransaction(const PropertyList& properties) {
    auto id = properties["id"].value<std::string>();

    std::string error;
    if (!FinanceService::DeleteTransaction(id, error)) {
        return std::unexpected(error);
    }

    cJSON* root = cJSON_CreateObject();
    if (root == nullptr) {
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddBoolToObject(root, "deleted", true);
    cJSON_AddStringToObject(root, "id", id.c_str());
    return root;
}

ToolResult FinanceMcpTool::HandleGetMonthlySpending(const PropertyList& properties) {
    auto period = properties["period"].value<std::string>();
    auto category = properties["category"].value<std::string>();
    auto subcategory = properties["subcategory"].value<std::string>();

    FinanceMonthlySpending spending;
    std::string error;
    if (!FinanceService::GetMonthlySpending(period, category, subcategory, spending, error)) {
        return std::unexpected(error);
    }

    cJSON* root = cJSON_CreateObject();
    if (root == nullptr) {
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddStringToObject(root, "speech_note", kSpeechNote);
    cJSON_AddStringToObject(root, "period", spending.period.c_str());
    if (!spending.current_period.empty()) {
        cJSON_AddStringToObject(root, "current_period", spending.current_period.c_str());
    }
    if (!spending.previous_period.empty()) {
        cJSON_AddStringToObject(root, "previous_period", spending.previous_period.c_str());
    }
    if (spending.distinct_periods > 0) {
        cJSON_AddNumberToObject(root, "distinct_periods", spending.distinct_periods);
    }
    AddSpokenVndField(root, "income", spending.income);
    AddSpokenVndField(root, "expenses", spending.expenses);
    AddSpokenVndField(root, "spent", spending.expenses);
    AddSpokenVndField(root, "net_cash_flow", spending.net_cash_flow);
    AddSpokenVndField(root, "remaining", spending.net_cash_flow);
    AddSpokenVndField(root, "total_income", spending.total_income);
    AddSpokenVndField(root, "total_expenses", spending.total_expenses);
    AddSpokenVndField(root, "total_net_cash_flow", spending.total_net_cash_flow);

    if (!spending.category.empty() || !spending.subcategory.empty()) {
        cJSON_AddStringToObject(root, "category", spending.category.c_str());
        cJSON_AddStringToObject(root, "subcategory", spending.subcategory.c_str());
        cJSON_AddBoolToObject(root, "category_found", spending.category_found);
        cJSON_AddStringToObject(root, "matched_category", spending.matched_category.c_str());
        cJSON_AddStringToObject(root, "matched_subcategory", spending.matched_subcategory.c_str());
        AddSpokenVndField(root, "category_amount", spending.category_amount);
        AddSpokenVndField(root, "category_prev_amount", spending.category_prev_amount);
        AddSpokenVndField(root, "category_total", spending.category_total);
        AddSpokenVndField(root, "category_avg", spending.category_avg);

        cJSON* subcategories = cJSON_CreateArray();
        if (subcategories != nullptr) {
            cJSON_AddItemToObject(root, "subcategories", subcategories);
            for (const auto& item : spending.subcategories) {
                cJSON* sub_obj = cJSON_CreateObject();
                if (sub_obj == nullptr) {
                    continue;
                }
                cJSON_AddStringToObject(sub_obj, "category", item.category.c_str());
                cJSON_AddStringToObject(sub_obj, "subcategory", item.subcategory.c_str());
                AddSpokenVndField(sub_obj, "amount", item.amount);
                AddSpokenVndField(sub_obj, "prev_amount", item.prev_amount);
                AddSpokenVndField(sub_obj, "total", item.total);
                AddSpokenVndField(sub_obj, "avg", item.avg);
                cJSON_AddItemToArray(subcategories, sub_obj);
            }
        }
    }

    cJSON* categories = cJSON_CreateArray();
    if (categories != nullptr) {
        cJSON_AddItemToObject(root, "categories", categories);
        for (const auto& item : spending.categories) {
            cJSON* cat_obj = cJSON_CreateObject();
            if (cat_obj == nullptr) {
                continue;
            }
            cJSON_AddStringToObject(cat_obj, "category", item.category.c_str());
            AddSpokenVndField(cat_obj, "amount", item.amount);
            AddSpokenVndField(cat_obj, "prev_amount", item.prev_amount);
            AddSpokenVndField(cat_obj, "total", item.total);
            AddSpokenVndField(cat_obj, "avg", item.avg);
            cJSON_AddItemToArray(categories, cat_obj);
        }
    }

    return root;
}
