#include "finance_mcp_tool.h"

#include <esp_log.h>
#include <cJSON.h>

#include "finance_service.h"

#define TAG "FinanceMcpTool"

namespace {

constexpr const char* kTransactionTypeHelp =
    "`Expenses` (money spent), `Income` (money received), or `Transfers` (moving money between "
    "own accounts). Amount is always positive; leave empty on add to auto-infer from category.";

constexpr const char* kCategoryNames =
    "`Income`, `Finance`, `Living`, `Travel`, `Food`, `Education`, `Personal`, `Family`, "
    "`Social`, `Shopping`, `Other`";

constexpr const char* kSubcategoryGuide =
    "Exact subcategory from the sheet's Category Guide (category is auto-aligned if matched): "
    "Income: `Salary` (luong), `Rental Income` (cho thue); "
    "Finance: `Loan Received` (vay nhan duoc), `Lending` (cho vay), `Fund` (quy), `Investments` "
    "(chung khoan), `Investment Income` (co tuc/loi nhuan), `Gold` (vang), `Deposit` (tiet kiem), "
    "`Property` (bat dong san); "
    "Living: `Rent` (thue nha), `Billing` (dien nuoc/internet/phone), `Home & Living` (noi that/do "
    "gia dung), `Groceries` (di cho/sieu thi), `Vehicle` (xang/gui xe/grab/metro/ship), "
    "`Subcription` (Netflix/ChatGPT/iCloud/apps); "
    "Travel: `Travel Tour` (khach san/ve may bay/du lich), `Hometown` (ve que/lien tinh); "
    "Food: `Snacks` (cua hang tien loi/an vat), `Dining Out` (nha hang/ca phe/tra/an ngoai), "
    "`Food Delivery` (dat do an); "
    "Education: `Education` (khoa hoc/dao tao/workshop); "
    "Personal: `Medical` (kham benh/thuoc/TPCN), `Personal Insurance` (bao hiem suc khoe), "
    "`Fitness` (gym/yoga), `JCT` (fandom JCT); "
    "Family: `Family` (gia dinh), `Sister` (Van van), `Pet` (thu cung); "
    "Social: `Relatives` (ho hang), `Friends` (ban be), `Colleague` (dong nghiep), "
    "`Donations & Charity` (tu thien); "
    "Shopping: `Skincare` (cham soc da/clinic), `Comestic, Beauty` (my pham/salon), `Clothing` "
    "(quan ao/giay dep), `Bags & Accessories` (tui/phu kien), `Electronics` (do dien tu/cong "
    "nghe), `Decoration` (trang tri/ca canh/cay canh), `Other Shopping`; "
    "Other: `Cash Adjustment`, `Pending Review`.";

constexpr const char* kPeriodHelp =
    "`today`, `yesterday`, `day_before_yesterday`, `week` (Mon-Sun), `month` (current 25th->24th "
    "billing cycle), `last_month` (previous billing cycle), explicit billing cycle `YYYY-MM` "
    "(e.g. `2026-11`), or explicit day `YYYY-MM-DD`.";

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
    cJSON_AddNumberToObject(root, "amount", static_cast<double>(result.amount));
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
            "before update/delete. Summarize concisely in speech.\n"
            "Args:\n"
            "  `period`: ") +
            kPeriodHelp +
            " Leave empty for all time.\n"
            "  `category`: Optional filter (" +
            kCategoryNames +
            ").\n"
            "  `subcategory`: Optional subcategory filter (e.g. `Dining Out`, `JCT`, `Sister`).\n"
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
            "category/subcategory breakdown for a 25th->24th billing cycle from the sheet.\n"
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
            "  `subcategory`: Optional subcategory (e.g. `Dining Out`, `Groceries`, `JCT`).",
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
    cJSON_AddStringToObject(root, "period", list.period.empty() ? "all" : list.period.c_str());
    cJSON_AddNumberToObject(root, "total_matching", list.total_matching);
    cJSON_AddNumberToObject(root, "sum_amount", static_cast<double>(list.sum_amount));
    cJSON_AddNumberToObject(root, "count", static_cast<double>(list.transactions.size()));

    cJSON* transactions = cJSON_CreateArray();
    if (transactions == nullptr) {
        cJSON_Delete(root);
        return std::unexpected("Failed to allocate JSON result");
    }
    cJSON_AddItemToObject(root, "transactions", transactions);

    for (const auto& transaction : list.transactions) {
        cJSON* item = cJSON_CreateObject();
        if (item == nullptr)
            continue;
        cJSON_AddStringToObject(item, "id", transaction.id.c_str());
        cJSON_AddStringToObject(item, "date", transaction.date.c_str());
        if (!transaction.period.empty()) {
            cJSON_AddStringToObject(item, "period", transaction.period.c_str());
        }
        cJSON_AddStringToObject(item, "transaction_type", transaction.transaction_type.c_str());
        cJSON_AddStringToObject(item, "description", transaction.description.c_str());
        cJSON_AddNumberToObject(item, "amount", static_cast<double>(transaction.amount));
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
    cJSON_AddNumberToObject(root, "income", static_cast<double>(spending.income));
    cJSON_AddNumberToObject(root, "expenses", static_cast<double>(spending.expenses));
    cJSON_AddNumberToObject(root, "spent", static_cast<double>(spending.expenses));
    cJSON_AddNumberToObject(root, "net_cash_flow", static_cast<double>(spending.net_cash_flow));
    cJSON_AddNumberToObject(root, "remaining", static_cast<double>(spending.net_cash_flow));
    cJSON_AddNumberToObject(root, "total_income", static_cast<double>(spending.total_income));
    cJSON_AddNumberToObject(root, "total_expenses", static_cast<double>(spending.total_expenses));
    cJSON_AddNumberToObject(root, "total_net_cash_flow",
                            static_cast<double>(spending.total_net_cash_flow));

    if (!spending.category.empty() || !spending.subcategory.empty()) {
        cJSON_AddStringToObject(root, "category", spending.category.c_str());
        cJSON_AddStringToObject(root, "subcategory", spending.subcategory.c_str());
        cJSON_AddBoolToObject(root, "category_found", spending.category_found);
        cJSON_AddStringToObject(root, "matched_category", spending.matched_category.c_str());
        cJSON_AddStringToObject(root, "matched_subcategory", spending.matched_subcategory.c_str());
        cJSON_AddNumberToObject(root, "category_amount",
                                static_cast<double>(spending.category_amount));
        cJSON_AddNumberToObject(root, "category_prev_amount",
                                static_cast<double>(spending.category_prev_amount));
        cJSON_AddNumberToObject(root, "category_total",
                                static_cast<double>(spending.category_total));
        cJSON_AddNumberToObject(root, "category_avg", static_cast<double>(spending.category_avg));

        cJSON* subcategories = cJSON_CreateArray();
        if (subcategories != nullptr) {
            cJSON_AddItemToObject(root, "subcategories", subcategories);
            for (const auto& item : spending.subcategories) {
                cJSON* sub_obj = cJSON_CreateObject();
                if (sub_obj == nullptr)
                    continue;
                cJSON_AddStringToObject(sub_obj, "category", item.category.c_str());
                cJSON_AddStringToObject(sub_obj, "subcategory", item.subcategory.c_str());
                cJSON_AddNumberToObject(sub_obj, "amount", static_cast<double>(item.amount));
                cJSON_AddNumberToObject(sub_obj, "prev_amount",
                                        static_cast<double>(item.prev_amount));
                cJSON_AddNumberToObject(sub_obj, "total", static_cast<double>(item.total));
                cJSON_AddNumberToObject(sub_obj, "avg", static_cast<double>(item.avg));
                cJSON_AddItemToArray(subcategories, sub_obj);
            }
        }
    }

    cJSON* categories = cJSON_CreateArray();
    if (categories != nullptr) {
        cJSON_AddItemToObject(root, "categories", categories);
        for (const auto& item : spending.categories) {
            cJSON* cat_obj = cJSON_CreateObject();
            if (cat_obj == nullptr)
                continue;
            cJSON_AddStringToObject(cat_obj, "category", item.category.c_str());
            cJSON_AddNumberToObject(cat_obj, "amount", static_cast<double>(item.amount));
            cJSON_AddNumberToObject(cat_obj, "prev_amount", static_cast<double>(item.prev_amount));
            cJSON_AddNumberToObject(cat_obj, "total", static_cast<double>(item.total));
            cJSON_AddNumberToObject(cat_obj, "avg", static_cast<double>(item.avg));
            cJSON_AddItemToArray(categories, cat_obj);
        }
    }

    return root;
}
