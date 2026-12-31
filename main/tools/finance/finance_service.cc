#include "finance_service.h"

#include <esp_log.h>
#include <cJSON.h>
#include <http.h>
#include <network_interface.h>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <ctime>
#include <memory>

#include "board.h"
#include "cjson_utils.h"

#include "../service_config.h"

#define TAG "FinanceService"

namespace {

constexpr int kHttpTimeoutMs = 15000;
constexpr size_t kMaxBodyBytes = 16 * 1024;
constexpr size_t kReadChunkBytes = 512;
constexpr int kMaxRedirects = 3;

std::string ReadBodyCapped(Http* http) {
    std::string body;
    size_t content_length = http->GetBodyLength();
    body.reserve(content_length > 0 ? std::min(content_length, kMaxBodyBytes) : kReadChunkBytes);

    char buffer[kReadChunkBytes];
    while (body.size() < kMaxBodyBytes) {
        auto read_result = http->Read(buffer, sizeof(buffer));
        if (!read_result || *read_result <= 0)
            break;
        body.append(buffer, *read_result);
    }
    return body;
}

// Google Apps Script Web Apps answer POST requests to their /exec URL with a 302 redirect to a
// one-off script.googleusercontent.com URL that must be fetched with GET.
bool OpenWithRedirects(const std::string& method, const std::string& url, const std::string& body,
                       std::unique_ptr<Http>& out_http, std::string& out_error) {
    std::string next_method = method;
    std::string next_url = url;
    bool send_body = true;

    for (int attempt = 0; attempt <= kMaxRedirects; attempt++) {
        auto network = Board::GetInstance().GetNetwork();
        auto http = network->CreateHttp(0);
        if (!http) {
            out_error = "Failed to create HTTP connection";
            return false;
        }
        http->SetTimeout(kHttpTimeoutMs);
        if (send_body && !body.empty()) {
            http->SetHeader("Content-Type", "application/json");
            http->SetContent(std::string(body));
        }

        auto opened = http->Open(next_method, next_url);
        if (!opened) {
            out_error = "Failed to connect to finance sheet: " + opened.error().ToString();
            return false;
        }

        auto status_code = http->GetStatusCode();
        if (!status_code) {
            out_error = "Failed to read finance sheet response status";
            return false;
        }

        if (*status_code >= 300 && *status_code < 400) {
            std::string location = http->GetResponseHeader("location");
            http->Close();
            if (location.empty()) {
                out_error = "Finance sheet redirected without a Location header";
                return false;
            }
            next_method = "GET";
            next_url = location;
            send_body = false;
            continue;
        }

        out_http = std::move(http);
        return true;
    }

    out_error = "Too many redirects from finance sheet";
    return false;
}

bool CallAppsScript(cJSON* request, CJsonUniquePtr& out_response, std::string& out_error) {
    CJsonStringUniquePtr request_str(cJSON_PrintUnformatted(request));
    if (!request_str) {
        out_error = "Failed to encode finance request";
        return false;
    }

    std::unique_ptr<Http> http;
    if (!OpenWithRedirects("POST", kFinanceApiUrl, request_str.get(), http, out_error)) {
        return false;
    }

    auto status_code = http->GetStatusCode();
    std::string body = ReadBodyCapped(http.get());
    http->Close();

    if (!status_code || *status_code != 200) {
        out_error = "Finance sheet request failed with status " +
                    (status_code ? std::to_string(*status_code) : std::string("?")) +
                    (body.empty() ? "" : (": " + body));
        return false;
    }
    if (body.empty()) {
        out_error = "Finance sheet returned an empty response";
        return false;
    }

    CJsonUniquePtr root(cJSON_Parse(body.c_str()));
    if (!root) {
        out_error = "Failed to parse finance sheet response";
        return false;
    }

    auto ok = cJSON_GetObjectItem(root.get(), "ok");
    if (!cJSON_IsTrue(ok)) {
        auto error_item = cJSON_GetObjectItem(root.get(), "error");
        out_error =
            cJSON_IsString(error_item) ? error_item->valuestring : "Finance sheet reported failure";
        return false;
    }

    out_response = std::move(root);
    return true;
}

bool GetLocalNow(struct tm& out_tm) {
    time_t now = time(nullptr);
    localtime_r(&now, &out_tm);
    return out_tm.tm_year >= 2025 - 1900;
}

std::string FormatDate(const struct tm& t) {
    char buf[16];
    strftime(buf, sizeof(buf), "%Y-%m-%d", &t);
    return buf;
}

struct tm AddDays(struct tm t, int days) {
    t.tm_mday += days;
    t.tm_isdst = -1;
    mktime(&t);
    return t;
}

bool AllDigits(const std::string& s, size_t begin, size_t end) {
    for (size_t i = begin; i < end; i++) {
        if (!std::isdigit(static_cast<unsigned char>(s[i])))
            return false;
    }
    return true;
}

// "YYYY-MM-DD"
bool LooksLikeDay(const std::string& s) {
    return s.size() == 10 && s[4] == '-' && s[7] == '-' && AllDigits(s, 0, 4) &&
           AllDigits(s, 5, 7) && AllDigits(s, 8, 10);
}

// "YYYY-MM"
bool LooksLikeMonth(const std::string& s) {
    return s.size() == 7 && s[4] == '-' && AllDigits(s, 0, 4) && AllDigits(s, 5, 7);
}

std::string ToLowerAscii(std::string s) {
    for (char& c : s) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return s;
}

bool IsCurrentPeriodKeyword(const std::string& lower) {
    return lower == "month" || lower == "current" || lower == "this_month";
}

bool IsPreviousPeriodKeyword(const std::string& lower) {
    return lower == "last_month" || lower == "previous" || lower == "prev";
}

struct tm ParseDate(const std::string& iso_date) {
    struct tm t = {};
    t.tm_year = std::stoi(iso_date.substr(0, 4)) - 1900;
    t.tm_mon = std::stoi(iso_date.substr(5, 2)) - 1;
    t.tm_mday = std::stoi(iso_date.substr(8, 2));
    t.tm_isdst = -1;
    mktime(&t);
    return t;
}

// Resolves a `date` argument ("today", "yesterday", "day_before_yesterday", or explicit
// "YYYY-MM-DD"; empty defaults to "today") into "YYYY-MM-DD". Explicit "YYYY-MM-DD" dates do not
// require the device clock to be synced.
bool ResolveDate(const std::string& date, std::string& out_iso_date) {
    std::string effective = date.empty() ? "today" : ToLowerAscii(date);
    if (LooksLikeDay(effective)) {
        out_iso_date = FormatDate(ParseDate(effective));
        return true;
    }

    struct tm today;
    if (!GetLocalNow(today))
        return false;

    if (effective == "today") {
        out_iso_date = FormatDate(today);
        return true;
    }
    if (effective == "yesterday") {
        out_iso_date = FormatDate(AddDays(today, -1));
        return true;
    }
    if (effective == "day_before_yesterday") {
        out_iso_date = FormatDate(AddDays(today, -2));
        return true;
    }
    return false;
}

// Resolves a calendar-date keyword ("today", "yesterday", "day_before_yesterday", "week") or an
// explicit "YYYY-MM-DD" into a half-open [out_start, out_end) date range.
// Billing cycles ("month"/"current", "last_month"/"previous", "YYYY-MM") are resolved on the
// sheet's Month column (col O) by Apps Script.
bool ResolvePeriodRange(const std::string& period, std::string& out_start, std::string& out_end,
                        std::string& out_label) {
    std::string effective = ToLowerAscii(period);

    if (LooksLikeDay(effective)) {
        struct tm day = ParseDate(effective);
        out_start = FormatDate(day);
        out_end = FormatDate(AddDays(day, 1));
        out_label = out_start;
        return true;
    }

    struct tm today;
    if (!GetLocalNow(today))
        return false;

    if (effective == "today") {
        out_start = FormatDate(today);
        out_end = FormatDate(AddDays(today, 1));
        out_label = "today";
        return true;
    }
    if (effective == "yesterday") {
        out_start = FormatDate(AddDays(today, -1));
        out_end = FormatDate(today);
        out_label = "yesterday";
        return true;
    }
    if (effective == "day_before_yesterday") {
        out_start = FormatDate(AddDays(today, -2));
        out_end = FormatDate(AddDays(today, -1));
        out_label = "day_before_yesterday";
        return true;
    }
    if (effective == "week") {
        int days_since_monday = (today.tm_wday + 6) % 7;  // tm_wday: 0=Sunday..6=Saturday
        struct tm week_start = AddDays(today, -days_since_monday);
        out_start = FormatDate(week_start);
        out_end = FormatDate(AddDays(week_start, 7));
        out_label = "week";
        return true;
    }
    return false;
}

std::string GetStringOrEmpty(const cJSON* obj, const char* key) {
    auto item = cJSON_GetObjectItem(obj, key);
    return cJSON_IsString(item) ? item->valuestring : "";
}

long long GetLongLongOrZero(const cJSON* obj, const char* key) {
    auto item = cJSON_GetObjectItem(obj, key);
    return cJSON_IsNumber(item) ? static_cast<long long>(item->valuedouble) : 0;
}

int GetIntOrZero(const cJSON* obj, const char* key) {
    auto item = cJSON_GetObjectItem(obj, key);
    return cJSON_IsNumber(item) ? item->valueint : 0;
}

void ParseMutationResponse(const cJSON* response, const std::string& fallback_id,
                           const std::string& fallback_date, const std::string& fallback_type,
                           const std::string& fallback_cat, const std::string& fallback_sub,
                           const std::string& fallback_desc, const std::string& fallback_noted,
                           long long fallback_amount, FinanceMutationResult& out_result) {
    std::string resp_id = GetStringOrEmpty(response, "id");
    std::string resp_date = GetStringOrEmpty(response, "date");
    std::string resp_type = GetStringOrEmpty(response, "transaction_type");
    std::string resp_cat = GetStringOrEmpty(response, "category");
    std::string resp_sub = GetStringOrEmpty(response, "subcategory");
    std::string resp_desc = GetStringOrEmpty(response, "description");
    std::string resp_noted = GetStringOrEmpty(response, "noted");
    auto resp_amt = cJSON_GetObjectItem(response, "amount");

    out_result.id = resp_id.empty() ? fallback_id : resp_id;
    out_result.row = GetIntOrZero(response, "row");
    out_result.date = resp_date.empty() ? fallback_date : resp_date;
    out_result.period = GetStringOrEmpty(response, "period");
    out_result.transaction_type = resp_type.empty() ? fallback_type : resp_type;
    out_result.category = resp_cat.empty() ? fallback_cat : resp_cat;
    out_result.subcategory = resp_sub.empty() ? fallback_sub : resp_sub;
    out_result.description = resp_desc.empty() ? fallback_desc : resp_desc;
    out_result.noted = resp_noted.empty() ? fallback_noted : resp_noted;
    out_result.amount =
        cJSON_IsNumber(resp_amt) ? static_cast<long long>(resp_amt->valuedouble) : fallback_amount;
}

}  // namespace

bool FinanceService::AddTransaction(long long amount, const std::string& transaction_type,
                                    const std::string& category, const std::string& subcategory,
                                    const std::string& description, const std::string& noted,
                                    const std::string& date, FinanceMutationResult& out_result,
                                    std::string& out_error) {
    std::string iso_date;
    if (!ResolveDate(date, iso_date)) {
        out_error = (date.empty() || ToLowerAscii(date) == "today")
                        ? "Device clock is not synced yet; try again in a moment"
                        : "Unrecognized date: " + date;
        return false;
    }

    long long abs_amount = std::llabs(amount);

    CJsonUniquePtr request(cJSON_CreateObject());
    if (!request) {
        out_error = "Failed to allocate finance request";
        return false;
    }
    cJSON_AddStringToObject(request.get(), "token", kFinanceApiSecret);
    cJSON_AddStringToObject(request.get(), "action", "add_transaction");
    cJSON_AddStringToObject(request.get(), "date", iso_date.c_str());
    cJSON_AddStringToObject(request.get(), "transaction_type", transaction_type.c_str());
    cJSON_AddNumberToObject(request.get(), "amount", static_cast<double>(abs_amount));
    cJSON_AddStringToObject(request.get(), "category", category.c_str());
    cJSON_AddStringToObject(request.get(), "subcategory", subcategory.c_str());
    cJSON_AddStringToObject(request.get(), "description", description.c_str());
    cJSON_AddStringToObject(request.get(), "noted", noted.c_str());

    ESP_LOGI(TAG, "Adding transaction: [%s] %lld %s/%s (%s) on %s", transaction_type.c_str(),
             abs_amount, category.c_str(), subcategory.c_str(), description.c_str(),
             iso_date.c_str());

    CJsonUniquePtr response;
    if (!CallAppsScript(request.get(), response, out_error)) {
        return false;
    }

    ParseMutationResponse(response.get(), "", iso_date, transaction_type, category, subcategory,
                          description, noted, abs_amount, out_result);
    return true;
}

bool FinanceService::UpdateTransaction(const std::string& id, long long amount,
                                       const std::string& transaction_type,
                                       const std::string& category, const std::string& subcategory,
                                       const std::string& description, const std::string& noted,
                                       const std::string& date, FinanceMutationResult& out_result,
                                       std::string& out_error) {
    if (id.empty()) {
        out_error = "Missing transaction id";
        return false;
    }

    std::string iso_date;
    if (!date.empty()) {
        if (!ResolveDate(date, iso_date)) {
            out_error = "Unrecognized date, or device clock is not synced yet: " + date;
            return false;
        }
    }

    CJsonUniquePtr request(cJSON_CreateObject());
    if (!request) {
        out_error = "Failed to allocate finance request";
        return false;
    }
    cJSON_AddStringToObject(request.get(), "token", kFinanceApiSecret);
    cJSON_AddStringToObject(request.get(), "action", "update_transaction");
    cJSON_AddStringToObject(request.get(), "id", id.c_str());
    if (amount >= 0) {
        cJSON_AddNumberToObject(request.get(), "amount", static_cast<double>(amount));
    }
    if (!transaction_type.empty()) {
        cJSON_AddStringToObject(request.get(), "transaction_type", transaction_type.c_str());
    }
    if (!category.empty()) {
        cJSON_AddStringToObject(request.get(), "category", category.c_str());
    }
    if (!subcategory.empty()) {
        cJSON_AddStringToObject(request.get(), "subcategory", subcategory.c_str());
    }
    if (!description.empty()) {
        cJSON_AddStringToObject(request.get(), "description", description.c_str());
    }
    if (!noted.empty()) {
        cJSON_AddStringToObject(request.get(), "noted", noted.c_str());
    }
    if (!iso_date.empty()) {
        cJSON_AddStringToObject(request.get(), "date", iso_date.c_str());
    }

    ESP_LOGI(TAG, "Updating finance transaction %s (amount=%lld, type=%s, cat=%s/%s, date=%s)",
             id.c_str(), amount, transaction_type.c_str(), category.c_str(), subcategory.c_str(),
             iso_date.c_str());

    CJsonUniquePtr response;
    if (!CallAppsScript(request.get(), response, out_error)) {
        return false;
    }

    ParseMutationResponse(response.get(), id, iso_date, transaction_type, category, subcategory,
                          description, noted, amount >= 0 ? amount : 0, out_result);
    return true;
}

bool FinanceService::DeleteTransaction(const std::string& id, std::string& out_error) {
    if (id.empty()) {
        out_error = "Missing transaction id";
        return false;
    }

    CJsonUniquePtr request(cJSON_CreateObject());
    if (!request) {
        out_error = "Failed to allocate finance request";
        return false;
    }
    cJSON_AddStringToObject(request.get(), "token", kFinanceApiSecret);
    cJSON_AddStringToObject(request.get(), "action", "delete_transaction");
    cJSON_AddStringToObject(request.get(), "id", id.c_str());

    ESP_LOGI(TAG, "Deleting finance transaction %s", id.c_str());

    CJsonUniquePtr response;
    return CallAppsScript(request.get(), response, out_error);
}

bool FinanceService::ListTransactions(const FinanceListFilter& filter,
                                      FinanceTransactionList& out_list, std::string& out_error) {
    out_list.period = filter.period;
    out_list.total_matching = 0;
    out_list.sum_amount = 0;
    out_list.transactions.clear();

    CJsonUniquePtr request(cJSON_CreateObject());
    if (!request) {
        out_error = "Failed to allocate finance request";
        return false;
    }
    cJSON_AddStringToObject(request.get(), "token", kFinanceApiSecret);
    cJSON_AddStringToObject(request.get(), "action", "list_transactions");
    cJSON_AddNumberToObject(request.get(), "limit", filter.limit);

    if (!filter.category.empty()) {
        cJSON_AddStringToObject(request.get(), "category", filter.category.c_str());
    }
    if (!filter.subcategory.empty()) {
        cJSON_AddStringToObject(request.get(), "subcategory", filter.subcategory.c_str());
    }
    if (!filter.transaction_type.empty()) {
        cJSON_AddStringToObject(request.get(), "transaction_type", filter.transaction_type.c_str());
    }
    if (!filter.query.empty()) {
        cJSON_AddStringToObject(request.get(), "query", filter.query.c_str());
    }

    std::string period_lower = ToLowerAscii(filter.period);
    if (filter.period.empty()) {
        cJSON_AddStringToObject(request.get(), "start", "");
        cJSON_AddStringToObject(request.get(), "end", "");
    } else if (IsCurrentPeriodKeyword(period_lower)) {
        cJSON_AddStringToObject(request.get(), "start", "");
        cJSON_AddStringToObject(request.get(), "end", "");
        cJSON_AddStringToObject(request.get(), "month", "current");
    } else if (IsPreviousPeriodKeyword(period_lower)) {
        cJSON_AddStringToObject(request.get(), "start", "");
        cJSON_AddStringToObject(request.get(), "end", "");
        cJSON_AddStringToObject(request.get(), "month", "previous");
    } else if (LooksLikeMonth(filter.period)) {
        cJSON_AddStringToObject(request.get(), "start", "");
        cJSON_AddStringToObject(request.get(), "end", "");
        cJSON_AddStringToObject(request.get(), "month", filter.period.c_str());
    } else {
        std::string start, end, label;
        if (!ResolvePeriodRange(filter.period, start, end, label)) {
            out_error = "Unrecognized period, or device clock is not synced yet: " + filter.period;
            return false;
        }
        cJSON_AddStringToObject(request.get(), "start", start.c_str());
        cJSON_AddStringToObject(request.get(), "end", end.c_str());
        out_list.period = label;
    }

    ESP_LOGI(TAG, "Listing finance transactions (period=%s, cat=%s/%s, type=%s, q=%s, limit=%d)",
             filter.period.empty() ? "all" : filter.period.c_str(), filter.category.c_str(),
             filter.subcategory.c_str(), filter.transaction_type.c_str(), filter.query.c_str(),
             filter.limit);

    CJsonUniquePtr response;
    if (!CallAppsScript(request.get(), response, out_error)) {
        return false;
    }

    std::string resolved_period = GetStringOrEmpty(response.get(), "period");
    if (!resolved_period.empty()) {
        out_list.period = resolved_period;
    }
    out_list.total_matching = GetIntOrZero(response.get(), "total_matching");
    out_list.sum_amount = GetLongLongOrZero(response.get(), "sum_amount");

    auto transactions = cJSON_GetObjectItem(response.get(), "transactions");
    if (cJSON_IsArray(transactions)) {
        cJSON* entry;
        cJSON_ArrayForEach (entry, transactions) {
            FinanceTransaction transaction;
            transaction.id = GetStringOrEmpty(entry, "id");
            transaction.row = GetIntOrZero(entry, "row");
            transaction.date = GetStringOrEmpty(entry, "date");
            transaction.period = GetStringOrEmpty(entry, "period");
            transaction.transaction_type = GetStringOrEmpty(entry, "transaction_type");
            transaction.description = GetStringOrEmpty(entry, "description");
            if (transaction.description.empty()) {
                transaction.description = GetStringOrEmpty(entry, "note");
            }
            transaction.amount = GetLongLongOrZero(entry, "amount");
            transaction.category = GetStringOrEmpty(entry, "category");
            transaction.subcategory = GetStringOrEmpty(entry, "subcategory");
            transaction.noted = GetStringOrEmpty(entry, "noted");
            out_list.transactions.push_back(std::move(transaction));
        }
    }
    if (out_list.total_matching == 0 && !out_list.transactions.empty()) {
        out_list.total_matching = static_cast<int>(out_list.transactions.size());
    }
    return true;
}

bool FinanceService::GetMonthlySpending(const std::string& period, const std::string& category,
                                        const std::string& subcategory,
                                        FinanceMonthlySpending& out_result,
                                        std::string& out_error) {
    CJsonUniquePtr request(cJSON_CreateObject());
    if (!request) {
        out_error = "Failed to allocate finance request";
        return false;
    }
    cJSON_AddStringToObject(request.get(), "token", kFinanceApiSecret);
    cJSON_AddStringToObject(request.get(), "action", "get_monthly_spending");

    std::string period_lower = ToLowerAscii(period);
    if (!period.empty()) {
        if (IsCurrentPeriodKeyword(period_lower)) {
            cJSON_AddStringToObject(request.get(), "period", "current");
        } else if (IsPreviousPeriodKeyword(period_lower)) {
            cJSON_AddStringToObject(request.get(), "period", "previous");
        } else if (LooksLikeMonth(period)) {
            cJSON_AddStringToObject(request.get(), "period", period.c_str());
        } else {
            out_error =
                "Unsupported billing period (expected 'month', 'last_month', or 'YYYY-MM'): " +
                period;
            return false;
        }
    }
    if (!category.empty()) {
        cJSON_AddStringToObject(request.get(), "category", category.c_str());
    }
    if (!subcategory.empty()) {
        cJSON_AddStringToObject(request.get(), "subcategory", subcategory.c_str());
    }

    ESP_LOGI(TAG, "Getting monthly spending (period=%s, category=%s, subcategory=%s)",
             period.empty() ? "current" : period.c_str(),
             category.empty() ? "all" : category.c_str(),
             subcategory.empty() ? "all" : subcategory.c_str());

    CJsonUniquePtr response;
    if (!CallAppsScript(request.get(), response, out_error)) {
        return false;
    }

    out_result.period = GetStringOrEmpty(response.get(), "period");
    out_result.current_period = GetStringOrEmpty(response.get(), "current_period");
    out_result.previous_period = GetStringOrEmpty(response.get(), "previous_period");
    out_result.distinct_periods = GetIntOrZero(response.get(), "distinct_periods");

    out_result.income = GetLongLongOrZero(response.get(), "income");
    auto expenses_item = cJSON_GetObjectItem(response.get(), "expenses");
    out_result.expenses = cJSON_IsNumber(expenses_item)
                              ? static_cast<long long>(expenses_item->valuedouble)
                              : GetLongLongOrZero(response.get(), "spent");
    auto net_item = cJSON_GetObjectItem(response.get(), "net_cash_flow");
    out_result.net_cash_flow = cJSON_IsNumber(net_item)
                                   ? static_cast<long long>(net_item->valuedouble)
                                   : GetLongLongOrZero(response.get(), "remaining");
    out_result.total_income = GetLongLongOrZero(response.get(), "total_income");
    out_result.total_expenses = GetLongLongOrZero(response.get(), "total_expenses");
    out_result.total_net_cash_flow = GetLongLongOrZero(response.get(), "total_net_cash_flow");

    out_result.category = category;
    out_result.subcategory = subcategory;
    out_result.category_found = cJSON_IsTrue(cJSON_GetObjectItem(response.get(), "category_found"));
    out_result.matched_category = GetStringOrEmpty(response.get(), "matched_category");
    out_result.matched_subcategory = GetStringOrEmpty(response.get(), "matched_subcategory");
    out_result.category_amount = GetLongLongOrZero(response.get(), "category_amount");
    out_result.category_prev_amount = GetLongLongOrZero(response.get(), "category_prev_amount");
    out_result.category_total = GetLongLongOrZero(response.get(), "category_total");
    out_result.category_avg = GetLongLongOrZero(response.get(), "category_avg");

    out_result.categories.clear();
    auto categories = cJSON_GetObjectItem(response.get(), "categories");
    if (cJSON_IsArray(categories)) {
        cJSON* entry;
        cJSON_ArrayForEach (entry, categories) {
            FinanceCategoryMonthly item;
            item.category = GetStringOrEmpty(entry, "category");
            item.amount = GetLongLongOrZero(entry, "amount");
            item.prev_amount = GetLongLongOrZero(entry, "prev_amount");
            item.total = GetLongLongOrZero(entry, "total");
            item.avg = GetLongLongOrZero(entry, "avg");
            out_result.categories.push_back(std::move(item));
        }
    }

    out_result.subcategories.clear();
    auto subcategories = cJSON_GetObjectItem(response.get(), "subcategories");
    if (cJSON_IsArray(subcategories)) {
        cJSON* entry;
        cJSON_ArrayForEach (entry, subcategories) {
            FinanceSubcategoryMonthly item;
            item.category = GetStringOrEmpty(entry, "category");
            item.subcategory = GetStringOrEmpty(entry, "subcategory");
            item.amount = GetLongLongOrZero(entry, "amount");
            item.prev_amount = GetLongLongOrZero(entry, "prev_amount");
            item.total = GetLongLongOrZero(entry, "total");
            item.avg = GetLongLongOrZero(entry, "avg");
            out_result.subcategories.push_back(std::move(item));
        }
    }

    return true;
}
