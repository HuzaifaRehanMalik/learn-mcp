// Step 9: the three widgets, served as MCP Apps UI resources (ui://...). A tool names its widget in
// _meta.ui.resourceUri; the host (Claude or ChatGPT) reads the resource and shows it in a sandboxed iframe
// with the tool's result. Hosts without MCP Apps ignore _meta and show the tool's text, so nothing breaks.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

// The version is in the URI: hosts cache UI resources, so a changed widget needs a new URI to be fetched again.
export const UI = {
  ordersTable: "ui://sales/orders-table-v1.html",
  salesChart: "ui://sales/sales-chart-v1.html",
  orderForm: "ui://sales/order-form-v1.html",
  taskStatus: "ui://sales/task-status-v1.html", // step 14
} as const;

const WIDGETS = [
  { uri: UI.ordersTable, name: "Orders table", html: WIDGET_HTML["orders-table"], description: "A table of the company's orders, with a Show more button." },
  { uri: UI.salesChart, name: "Sales chart", html: WIDGET_HTML["sales-chart"], description: "A bar chart of revenue by month, product or customer." },
  { uri: UI.orderForm, name: "Order form", html: WIDGET_HTML["order-form"], description: "A form to create an order for an existing customer." },
  { uri: UI.taskStatus, name: "Task status", html: WIDGET_HTML["task-status"], description: "Progress of a sales report task, then the finished report." },
];

export function registerWidgets(server: McpServer) {
  for (const w of WIDGETS) {
    registerAppResource(server, w.name, w.uri, { description: w.description }, async () => ({
      contents: [{
        uri: w.uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: w.html,
        // No outside origins: the widgets are self-contained and fetch data only through the host (callServerTool).
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
      }],
    }));
  }
}
