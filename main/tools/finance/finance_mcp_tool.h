#ifndef FINANCE_MCP_TOOL_H
#define FINANCE_MCP_TOOL_H

#include "mcp_server.h"

// Registers personal-finance MCP tools backed by the "Transactions" Google Sheet tab
// (see finance_service.h / apps_script.gs). Call once during startup.
class FinanceMcpTool {
public:
    static void Initialize();

private:
    static ToolResult HandleAddTransaction(const PropertyList& properties);
    static ToolResult HandleUpdateTransaction(const PropertyList& properties);
    static ToolResult HandleListTransactions(const PropertyList& properties);
    static ToolResult HandleDeleteTransaction(const PropertyList& properties);
    static ToolResult HandleGetMonthlySpending(const PropertyList& properties);
};

#endif  // FINANCE_MCP_TOOL_H
