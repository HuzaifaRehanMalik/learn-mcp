// OrdersTable: renders list_orders' result. "Show more" fetches the next page through the host
// (app.callServerTool), with the same filters the model used, so the widget never talks to the server directly.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, readResult, Shell, useTool } from "./shared";

type Order = { order_id: string; order_date: string; customer: string; products: number; total: number };
type Page = { orders: Order[]; matching_orders: number; matching_revenue: number; next_cursor: string | null };

function OrdersTable() {
  const state = useTool<Page>("OrdersTable");
  const [rows, setRows] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  useEffect(() => { // a new result from the model replaces the table
    if (state.data) { setRows(state.data.orders); setCursor(state.data.next_cursor); setMoreError(null); }
  }, [state.data]);

  async function more() {
    if (!state.app || !cursor) return;
    setBusy(true);
    setMoreError(null);
    try {
      const { data, error } = readResult<Page>(await state.app.callServerTool({ name: "list_orders", arguments: { ...state.input, cursor } }));
      if (error || !data) setMoreError(error ?? "No data came back.");
      else { setRows((r) => [...r, ...data.orders]); setCursor(data.next_cursor); }
    } catch (err) {
      setMoreError(`Could not load more orders: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const d = state.data;
  return (
    <Shell title="Orders" state={state}>
      {d && (
        <>
          <p className="muted">{d.matching_orders} matching order(s), revenue {money(d.matching_revenue)}. Showing {rows.length}.</p>
          {rows.length === 0 ? <p>No orders match those filters.</p> : (
            <table>
              <thead><tr><th>Order</th><th>Date</th><th>Customer</th><th className="num">Products</th><th className="num">Total</th></tr></thead>
              <tbody>
                {rows.map((o) => (
                  <tr key={o.order_id}><td>{o.order_id}</td><td>{o.order_date}</td><td>{o.customer}</td><td className="num">{o.products}</td><td className="num">{money(o.total)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          {moreError && <p className="error" role="alert">{moreError}</p>}
          {cursor && <div className="row"><button onClick={more} disabled={busy}>{busy ? "Loading…" : "Show more"}</button></div>}
        </>
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
